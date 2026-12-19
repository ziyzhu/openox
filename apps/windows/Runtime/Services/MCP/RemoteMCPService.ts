import { nativeTheme, shell } from "electron";
import { ServiceImageLoader, type RemoteMCPIcon } from "../ServiceImageLoader";
import { ToolListChangedNotificationSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import appPackage from "../../../package.json" with { type: "json" };
import type { Vault } from "../../../Windows/Main/providers";
import type { Repository } from "../Repository/Repository";
import { credentialKey, type Permission, type ServiceCaller, type ServiceOrigin } from "../Service";
import type { ServiceApproval } from "../ServiceApproval";
import type { ServiceNames } from "../ServicePreferences";
import { Log, errorText } from "../../../Diagnostics/Logging";
import type { MCPConnection } from "../../../Windows/Shared/contracts";
import { streamPublic } from "../Web/PublicWeb/WebFetchClient";
import { RemoteMCPAttachments, type RemoteMCPFileTransfer } from "./RemoteMCPAttachments";
import { RemoteMCPOAuth, remoteMCPEndpoint } from "./RemoteMCPOAuth";

const maximumTools = 1000;
const maximumToolPages = 100;

class SignInRequired extends Error {}

function errorContent(content: unknown) {
  const blocks = Array.isArray(content) ? content as { type?: string; text?: string }[] : [];
  return blocks.flatMap(block => block.type === "text" && block.text ? [block.text] : []).join("\n") || "The MCP tool reported an error.";
}

export class RemoteMCPService {
  private readonly toolLists = new Map<string, Tool[]>();
  private readonly icons = new Map<string, string>();
  private clients = new Map<string, Promise<Client>>();
  private connections = new Map<string, AbortController>();
  private readonly lifetime = new AbortController();
  private disconnects = new Map<string, number>();
  private disconnecting = new Set<string>();

  constructor(private readonly vault: Vault, private readonly repository: Repository, private readonly approval: ServiceApproval,
    private readonly names: ServiceNames, private readonly openSignIn: (url: URL) => Promise<void> = url => shell.openExternal(url.href)) {}

  endpoint(input: string) { return remoteMCPEndpoint(input); }

  generation(id: string) { return this.disconnects.get(id) ?? 0; }

  updating(id: string) { return this.disconnecting.has(id); }

  connected(id: string) { return this.clients.has(id); }

  client(id: string) { return this.clients.get(id); }

  toolList(id: string) { return this.toolLists.get(id); }

  icon(id: string) { return this.icons.get(id); }

  tools(id: string) {
    return (this.toolLists.get(id) ?? []).map(tool => ({ id: tool.name, label: tool.title ?? tool.name, description: tool.description ?? "", approval: "Always ask", input: RemoteMCPAttachments.inputSchema(tool.inputSchema) }));
  }

  async listTools(id: string, client: Client, signal?: AbortSignal) {
    const tools = new Map<string, Tool>();
    if (client.getServerCapabilities()?.tools) {
      let cursor: string | undefined;
      let pages = 0;
      do {
        if (++pages > maximumToolPages) throw new Error("This MCP server provides too many tools.");
        const page = await client.listTools({ cursor }, { timeout: 15000, signal });
        for (const tool of page.tools) {
          if (tools.has(tool.name)) throw new Error("This MCP server returned an invalid tool list.");
          tools.set(tool.name, tool);
        }
        if (tools.size > maximumTools) throw new Error("This MCP server provides too many tools.");
        cursor = page.nextCursor || undefined;
      } while (cursor);
    }
    const list = [...tools.values()];
    this.toolLists.set(id, list);
    Log.service.info(`RemoteMCP.tools id=${id} count=${list.length}`);
    return list;
  }

  async activate(origin: ServiceOrigin, signIn: boolean): Promise<MCPConnection> {
    const { id, kind } = origin.view;
    if (kind !== "mcp") throw new Error("This service is not an MCP server.");
    const generation = this.generation(id);
    try {
      const { client } = await this.session(origin, async () => { if (!signIn) throw new SignInRequired(); }, undefined, generation, signIn);
      await this.listTools(id, client);
      this.check(id, generation);
      const icon = this.icons.get(id);
      return { state: "connected", ...(icon ? { icon } : {}) };
    } catch (error) {
      if (error instanceof SignInRequired) return { state: "signIn" };
      Log.service.warning(`RemoteMCP.activate failed id=${id} error=${errorText(error)}`);
      return { state: "failed", message: errorText(error) };
    }
  }

  throwIfClosed() { this.lifetime.signal.throwIfAborted(); }

  check(id: string, generation: number) {
    this.lifetime.signal.throwIfAborted();
    if (this.disconnecting.has(id) || (this.disconnects.get(id) ?? 0) !== generation) {
      throw new Error("The MCP service was disconnected. Start a new action to connect it again.");
    }
  }

  credentialCheck(origin: ServiceOrigin, signal?: AbortSignal) {
    const id = origin.view.id;
    const generation = this.generation(id);
    return () => { signal?.throwIfAborted(); this.check(id, generation); this.repository.verify(id, origin); };
  }

  updateKeys(origin: ServiceOrigin, check: () => void, clear = false, oauthOnly = false) {
    return this.vault.updateMCPKeys(credentialKey(origin), [credentialKey(origin, "streamable-http"), credentialKey(origin, "sse")],
      credentialKey(origin, origin.transport), clear, () => { this.lifetime.signal.throwIfAborted(); check(); }, oauthOnly);
  }

  reset(id: string) {
    this.connections.get(id)?.abort();
    this.connections.delete(id);
    const client = this.clients.get(id);
    this.clients.delete(id);
    this.toolLists.delete(id);
    if (client) void client.then(current => current.close(), () => {});
  }

  async suspend<T>(id: string, operation: () => Promise<T>) {
    this.disconnects.set(id, this.generation(id) + 1);
    this.disconnecting.add(id);
    this.reset(id);
    try { return await operation(); }
    finally { this.disconnecting.delete(id); }
  }

  async credentialInfo(origin: ServiceOrigin) {
    const check = this.credentialCheck(origin);
    await this.updateKeys(origin, check);
    const key = await this.vault.serviceKey(credentialKey(origin));
    check();
    return { mode: "bearer" as const, state: key ? "configured" : "notConfigured" };
  }

  saveCredential(origin: ServiceOrigin, key: string, verify?: () => void) {
    const id = origin.view.id;
    return this.repository.exclusive(() => this.suspend(id, async () => {
      const check = () => { this.lifetime.signal.throwIfAborted(); verify?.(); this.repository.verify(id, origin); };
      await this.updateKeys(origin, check);
      await this.vault.saveServiceKey(credentialKey(origin), key, { check });
    }));
  }

  async authorization(id: string, clear = false, verify?: () => void) {
    const origin = this.repository.get(id);
    if (origin.view.kind !== "mcp") throw new Error("This service does not support MCP authorization.");
    const key = "mcp-oauth:" + credentialKey(origin);
    if (clear) return this.repository.exclusive(async () => {
      this.repository.verify(id, origin);
      await this.suspend(id, () => this.updateKeys(origin, () => { verify?.(); this.repository.verify(id, origin); }, true, true));
      return false;
    });
    const check = this.credentialCheck(origin);
    await this.updateKeys(origin, check);
    const saved = await this.vault.serviceKey(key);
    check();
    return !!JSON.parse(saved ?? "{}").tokens?.access_token;
  }

  async perform(origin: ServiceOrigin, actionID: string, args: unknown, approve: Permission, signal: AbortSignal | undefined, generation: number, caller: ServiceCaller) {
    const id = origin.view.id;
    this.check(id, generation);
    if (actionID === "connectionStatus" || actionID === "authorize") {
      await this.approval.approveService(origin, actionID, approve, actionID === "authorize" ? "Authorize this MCP service" : "Check this MCP service’s authorization", args);
      this.check(id, generation);
      if (actionID === "authorize" && caller.login) {
        const connection = await this.activate(origin, false);
        if (connection.state === "failed") throw new Error(connection.message);
        if (connection.state === "signIn") await caller.login(origin.view, async () => {
          const { client } = await this.session(origin, async () => {}, signal, generation);
          await this.listTools(id, client, signal);
        });
      } else if (actionID === "authorize") await this.invoke(origin, "list", {}, approve, signal, true, generation, caller);
      const credential = await this.authorization(id) || !!await this.vault.serviceKey(credentialKey(origin));
      this.check(id, generation);
      const state = credential ? "authorized" : this.clients.has(id) ? "notRequired" : "authorizationRequired";
      return actionID === "authorize" ? { completed: true, completion: state, state } : { state };
    }
    return this.invoke(origin, actionID, args, approve, signal, true, generation, caller);
  }

  private async invoke(origin: ServiceOrigin, action: string, args: unknown, approve: Permission, signal: AbortSignal | undefined, retry: boolean, generation: number, transfer: RemoteMCPFileTransfer): Promise<unknown> {
    const id = origin.view.id;
    this.check(id, generation);
    await this.approval.approveService(origin, action, retry ? approve : async () => {}, action === "list" ? "Connect to this MCP server" : "Run the MCP action " + action, args);
    this.check(id, generation);
    const { client, pending } = await this.session(origin, approve, signal, generation);
    try {
      if (action === "list") {
        const tools = await this.listTools(id, client, signal);
        this.check(id, generation);
        return { tools: tools.map(tool => ({ ...tool, inputSchema: RemoteMCPAttachments.inputSchema(tool.inputSchema) })) };
      }
      const tool = (this.toolLists.get(id) ?? await this.listTools(id, client, signal)).find(({ name }) => name === action);
      if (!tool) throw new Error("The service does not declare this action");
      const input = await RemoteMCPAttachments.arguments(args ?? {}, tool.inputSchema, transfer.read);
      this.check(id, generation);
      const result = await client.callTool({ name: action, arguments: input }, undefined, { timeout: 45000, signal });
      this.check(id, generation);
      if (result.isError) throw new Error(errorContent(result.content));
      const { value, files } = RemoteMCPAttachments.result({ content: result.content, structuredContent: result.structuredContent });
      await transfer.receive(files);
      Log.service.info(`RemoteMCP.invoke completed id=${id} action=${action} files=${files.length}`);
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      this.check(id, generation);
      if (retry && (error instanceof StreamableHTTPError && error.code === 401 || error instanceof Error && error.message.startsWith("Error POSTing to endpoint (HTTP 401)"))) {
        if (this.clients.get(id) === pending) this.reset(id);
        return this.invoke(origin, action, args, approve, signal, false, generation, transfer);
      }
      if (!client.transport && this.clients.get(id) === pending) this.reset(id);
      throw error;
    }
  }

  async useFiles<T>(origin: ServiceOrigin, operation: (client: Client) => Promise<T>, signal?: AbortSignal, retry = true): Promise<T> {
    const id = origin.view.id;
    const generation = this.generation(id);
    const { client, pending } = await this.session(origin, async () => { throw new Error("Sign in to this MCP service with its authorize action first."); }, signal, generation);
    try {
      const result = await operation(client);
      signal?.throwIfAborted();
      this.check(id, generation);
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      this.check(id, generation);
      if (!retry || !(error instanceof StreamableHTTPError) || ![401, 404].includes(error.code ?? 0)) throw error;
      if (this.clients.get(id) === pending) this.reset(id);
      return this.useFiles(origin, operation, signal, false);
    }
  }

  private async session(origin: ServiceOrigin, approve: Permission, signal: AbortSignal | undefined, generation: number, interactive = true) {
    const id = origin.view.id;
    this.check(id, generation);
    if (this.repository.current(id) !== origin) throw new Error("The service changed. Run the action again to review the current version.");
    let pending = this.clients.get(id);
    if (!pending) {
      const connection = new AbortController();
      this.connections.set(id, connection);
      const connecting = signal ? AbortSignal.any([signal, connection.signal]) : connection.signal;
      pending = this.connect(origin, approve, connecting, interactive).finally(() => {
        if (this.connections.get(id) === connection) this.connections.delete(id);
      });
      this.clients.set(id, pending);
    }
    const client = await pending.catch(error => {
      if (this.clients.get(id) === pending) this.reset(id);
      throw error;
    });
    signal?.throwIfAborted();
    this.check(id, generation);
    if (this.clients.get(id) !== pending) throw new Error("The service connection changed. Try again.");
    return { client, pending };
  }

  private async connect(origin: ServiceOrigin, approve: Permission, signal: AbortSignal, interactive: boolean) {
    const url = remoteMCPEndpoint(origin.view.url!);
    const key = credentialKey(origin);
    const check = this.credentialCheck(origin, signal);
    await this.updateKeys(origin, check);
    const secret = await this.vault.serviceKey(key);
    check();
    const oauth = new RemoteMCPOAuth(this.vault, "mcp-oauth:" + key, url, signal);
    let challenge: ReturnType<typeof extractWWWAuthenticateParams> | undefined;
    let lastStatus: number | undefined;
    const connect = async (token?: string, sse = origin.transport === "sse") => {
      challenge = undefined;
      lastStatus = undefined;
      const headers = token ? { Authorization: "Bearer " + token } : undefined;
      const client = new Client({ name: "OpenOx", version: appPackage.version });
      const request: typeof fetch = Object.assign(async (...[input, init]: Parameters<typeof fetch>) => {
        const source = new Request(input, init);
        const target = new URL(source.url);
        if (target.origin !== url.origin) throw new Error("The MCP service changed origins.");
        const response = await streamPublic(target, { httpsOnly: true, allowTailscale: true,
          method: source.method, headers: Object.fromEntries(source.headers), signal: source.signal,
          body: source.body ? Buffer.from(await source.arrayBuffer()) : undefined });
        lastStatus = response.status;
        if (response.status === 401 || response.status === 403) challenge = extractWWWAuthenticateParams(response);
        return response;
      }, { preconnect() {} });
      const options = { requestInit: { headers }, fetch: request };
      const transport = sse ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options);
      try { await client.connect(transport, { timeout: 15000, signal }); }
      catch (error) { await client.close(); throw error; }
      const icons = (client.getServerVersion() as { icons?: RemoteMCPIcon[] } | undefined)?.icons ?? [];
      Log.service.info(`RemoteMCP.connect id=${origin.view.id} icons=${icons.length}`);
      if (icons.length && !origin.faviconUrl) {
        const image = await ServiceImageLoader.data(icons, url, nativeTheme.shouldUseDarkColors ? "dark" : "light", signal).catch(() => undefined);
        if (image) this.icons.set(origin.view.id, image);
      }
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        await this.listTools(origin.view.id, client).catch(error => Log.service.warning(`RemoteMCP.toolsChanged failed id=${origin.view.id} error=${errorText(error)}`));
      });
      return client;
    };
    let useSSE = origin.transport === "sse";
    const token = secret ?? (await oauth.tokens())?.access_token;
    try {
      try { return await connect(token, useSSE); }
      catch (error) {
        if (origin.transport !== "auto" || ![400, 404, 405].includes(lastStatus ?? 0)) throw error;
        useSSE = true;
        return await connect(token, useSSE);
      }
    }
    catch (error) {
      if (secret || !challenge) throw error;
      if (!interactive && !await oauth.tokens()) throw new SignInRequired();
      await oauth.authorize(challenge, signal, async () => { await approve(this.names.name(origin.view), "Authorize this service in your browser."); },
        this.openSignIn);
      signal.throwIfAborted();
      return connect((await oauth.tokens())?.access_token, useSSE);
    }
  }

  close() {
    this.lifetime.abort(new Error("The Profile closed during the MCP operation."));
    for (const id of this.clients.keys()) this.reset(id);
  }
}
