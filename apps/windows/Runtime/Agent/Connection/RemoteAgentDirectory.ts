import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Log, errorText } from "../../../Diagnostics/Logging";
import { isMissing } from "../../Storage/StorageRoot";
import type { JSONObject } from "../../Durable/DurableRuntime";
import type { AgentModelReference } from "./RemoteAgentBinding";
import { RemoteAgentClient } from "./RemoteAgentClient";

export type RemoteAgent = { name: string; endpoint: string; model?: AgentModelReference };

export type RemoteAgentConfiguration = { format: 1; agents: RemoteAgent[]; defaultEndpoint?: string };

export type RemoteAgentModel = { reference: AgentModelReference; name: string; reasoning: boolean; thinkingLevels: string[]; contextWindow?: number };

export type RemoteAgentStatus =
  | { kind: "checking" }
  | { kind: "online"; implementation: string; version: string; machine: string; cwd?: string }
  | { kind: "offline"; error: string };

export const emptyRemoteAgentConfiguration = (): RemoteAgentConfiguration => ({ format: 1, agents: [] });

const defaultPort = 9878;
const descriptionFreshness = 600000;
const sameReference = (a: AgentModelReference | undefined, b: AgentModelReference | undefined) => a?.provider === b?.provider && a?.id === b?.id;
const same = (a: RemoteAgentConfiguration, b: RemoteAgentConfiguration) => JSON.stringify(remoteAgentConfigurationJSON(a)) === JSON.stringify(remoteAgentConfigurationJSON(b));

export function remoteAgentConfigurationJSON(value: RemoteAgentConfiguration): JSONObject {
  return { agents: value.agents.map(agent => ({ ...agent.model ? { model: { id: agent.model.id, provider: agent.model.provider } } : {}, endpoint: agent.endpoint, name: agent.name })),
    ...value.defaultEndpoint ? { defaultEndpoint: value.defaultEndpoint } : {}, format: 1 };
}

export function remoteAgentConfiguration(value: unknown): RemoteAgentConfiguration {
  const fields = value as Partial<RemoteAgentConfiguration> | null;
  if (!fields || typeof fields !== "object" || fields.format !== 1 || !Array.isArray(fields.agents)) throw new Error("Remote agent configuration");
  const agents = fields.agents.map((agent): RemoteAgent => {
    if (!agent || typeof agent.name !== "string" || typeof agent.endpoint !== "string") throw new Error("Remote agent configuration");
    const model = agent.model;
    return { name: agent.name, endpoint: agent.endpoint,
      ...model && typeof model.provider === "string" && typeof model.id === "string" ? { model: { provider: model.provider, id: model.id } } : {} };
  });
  return { format: 1, agents, ...typeof fields.defaultEndpoint === "string" ? { defaultEndpoint: fields.defaultEndpoint } : {} };
}

export function validatedRemoteAgentConfiguration(value: RemoteAgentConfiguration): RemoteAgentConfiguration {
  if (value.format !== 1 || value.agents.length > 20) throw new Error("Agent configuration needs format 1 and at most 20 agents");
  const agents = value.agents.map((agent): RemoteAgent => {
    const name = agent.name.trim();
    if (!name || [...name].length > 100) throw new Error("Each agent needs a name of 1–100 characters");
    const endpoint = RemoteAgentDirectory.endpoint(agent.endpoint);
    if (!endpoint) throw new Error(`Agent ${name} has an invalid address; use a Tailscale name such as my-mac.tailnet.ts.net or a ws:// or wss:// URL`);
    return { name, endpoint, ...agent.model ? { model: agent.model } : {} };
  });
  if (new Set(agents.map(agent => agent.name.toLowerCase())).size !== agents.length || new Set(agents.map(agent => agent.endpoint)).size !== agents.length) {
    throw new Error("Agent names and addresses must be unique");
  }
  if (value.defaultEndpoint === undefined) return { format: 1, agents };
  const endpoint = RemoteAgentDirectory.endpoint(value.defaultEndpoint);
  if (!endpoint || !agents.some(agent => agent.endpoint === endpoint)) throw new Error("defaultEndpoint must be the address of a listed agent, or null for this device");
  return { format: 1, agents, defaultEndpoint: endpoint };
}

export function loadRemoteAgentConfiguration(path: string): RemoteAgentConfiguration {
  try { return remoteAgentConfiguration(JSON.parse(readFileSync(path, "utf8"))); }
  catch (error) {
    if (!isMissing(error)) Log.agent.error(`RemoteAgentConfiguration.load failed error=${errorText(error)}`);
    return emptyRemoteAgentConfiguration();
  }
}

export function defaultRemoteAgentName(stateRoot: string) {
  const configuration = loadRemoteAgentConfiguration(join(stateRoot, "remote-agents.json"));
  return configuration.agents.find(agent => agent.endpoint === configuration.defaultEndpoint)?.name;
}

export class RemoteAgentDirectory {
  static readonly defaultPort = defaultPort;

  configuration: RemoteAgentConfiguration;
  readonly statuses = new Map<string, RemoteAgentStatus>();
  readonly models = new Map<string, RemoteAgentModel[]>();
  readonly defaultModels = new Map<string, AgentModelReference>();
  readonly defaultThinkingLevels = new Map<string, string>();
  changed?: () => void;
  private clients = new Map<string, RemoteAgentClient>();
  private retries = new Map<string, ReturnType<typeof setTimeout>>();
  private described = new Map<string, { status: RemoteAgentStatus; at: number }>();
  private closed = false;

  constructor(private readonly path: string) {
    this.configuration = loadRemoteAgentConfiguration(path);
  }

  reconnect(reason: string) {
    Log.agent.info(`RemoteAgentDirectory.reconnect reason=${reason} clients=${this.clients.size}`);
    for (const client of this.clients.values()) client.kick(reason);
  }

  close() {
    this.closed = true;
    for (const retry of this.retries.values()) clearTimeout(retry);
    this.retries.clear();
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }

  get agents() { return this.configuration.agents; }

  get defaultEndpoint() {
    return this.configuration.defaultEndpoint && this.agent(this.configuration.defaultEndpoint)?.endpoint;
  }

  get defaultBinding() {
    const endpoint = this.defaultEndpoint;
    return endpoint ? { endpoint, model: this.newConversationModel(endpoint) } : undefined;
  }

  newConversationModel(endpoint: string) { return this.agent(endpoint)?.model ?? this.defaultModels.get(endpoint); }

  setDefaultModel(model: AgentModelReference | undefined, endpoint: string) {
    const index = this.configuration.agents.findIndex(agent => agent.endpoint === endpoint);
    if (index < 0) return;
    const agents = this.configuration.agents.map((agent, at) => at === index ? { name: agent.name, endpoint: agent.endpoint, ...model ? { model } : {} } : agent);
    this.persist({ ...this.configuration, agents });
    Log.agent.info(`RemoteAgentDirectory.defaultModel endpoint=${endpoint} model=${model ? `${model.provider}/${model.id}` : "agent"}`);
  }

  setDefault(endpoint: string | undefined) {
    const { defaultEndpoint: _previous, ...rest } = this.configuration;
    this.persist({ ...rest, ...endpoint ? { defaultEndpoint: endpoint } : {} });
    Log.agent.info(`RemoteAgentDirectory.default endpoint=${endpoint ?? "local"}`);
  }

  agent(endpoint: string) { return this.configuration.agents.find(agent => agent.endpoint === endpoint); }

  client(endpoint: string) {
    const known = this.clients.get(endpoint);
    if (known) return known;
    const client = new RemoteAgentClient(endpoint);
    if (this.closed || !this.agent(endpoint)) {
      client.close();
      return client;
    }
    client.keepAlive = () => this.agent(endpoint) !== undefined;
    client.onConnect = () => this.markConnected(endpoint);
    client.onDisconnect = reason => this.markDisconnected(endpoint, reason);
    this.clients.set(endpoint, client);
    return client;
  }

  private markConnected(endpoint: string) {
    if (this.statuses.get(endpoint)?.kind !== "offline") return;
    const description = this.described.get(endpoint);
    const known = description && performance.now() - description.at < descriptionFreshness ? description.status : undefined;
    Log.agent.info(`RemoteAgentDirectory.connected endpoint=${endpoint} described=${known ? "fresh" : "stale"}`);
    if (!known) {
      void this.refresh(endpoint, true);
      return;
    }
    this.statuses.set(endpoint, known);
    this.changed?.();
  }

  private markDisconnected(endpoint: string, reason: string) {
    if (this.statuses.get(endpoint)?.kind !== "online") return;
    this.statuses.set(endpoint, { kind: "offline", error: reason });
    Log.agent.info(`RemoteAgentDirectory.disconnected endpoint=${endpoint}`);
    this.changed?.();
  }

  add(name: string, endpoint: string) {
    const next = validatedRemoteAgentConfiguration({ ...this.configuration, agents: [...this.configuration.agents.filter(item => item.endpoint !== endpoint), { name: name.trim(), endpoint }] });
    const agent = next.agents.find(item => item.endpoint === endpoint)!;
    this.persist(next);
    Log.agent.info(`RemoteAgentDirectory.add endpoint=${endpoint} count=${this.configuration.agents.length}`);
    void this.refresh(endpoint);
    return agent;
  }

  replace(next: RemoteAgentConfiguration) {
    this.write(next);
    this.adopt(next, "replace");
  }

  reloadConfiguration() {
    const next = loadRemoteAgentConfiguration(this.path);
    if (same(next, this.configuration)) return;
    this.adopt(next, "profile");
  }

  private adopt(next: RemoteAgentConfiguration, reason: string) {
    const kept = new Set(next.agents.map(agent => agent.endpoint));
    for (const { endpoint } of this.configuration.agents) if (!kept.has(endpoint)) this.forget(endpoint);
    this.configuration = next;
    Log.agent.info(`RemoteAgentDirectory.${reason} count=${next.agents.length} default=${next.defaultEndpoint ?? "local"}`);
    this.changed?.();
    void this.refreshAll();
  }

  async refreshUnknown() {
    await this.refreshWhere(status => status === undefined || status.kind === "checking");
  }

  private async refreshWhere(matches: (status: RemoteAgentStatus | undefined) => boolean) {
    await Promise.all(this.configuration.agents.filter(agent => matches(this.statuses.get(agent.endpoint))).map(agent => this.refresh(agent.endpoint)));
  }

  get appInformation() {
    return this.configuration.agents.map(agent => {
      const status = this.statuses.get(agent.endpoint);
      const fields: JSONObject = { name: agent.name, address: agent.endpoint, default: this.configuration.defaultEndpoint === agent.endpoint,
        models: this.models.get(agent.endpoint)?.length ?? 0 };
      if (status?.kind === "online") {
        fields.status = "online";
        fields.agent = `${status.implementation} ${status.version}`;
        fields.machine = status.machine;
        if (status.cwd !== undefined) fields.cwd = status.cwd;
      } else if (status?.kind === "offline") {
        fields.status = "offline";
        fields.error = [...status.error].slice(0, 200).join("");
      } else fields.status = "checking";
      return fields;
    });
  }

  remove(endpoint: string) {
    const { defaultEndpoint, ...rest } = this.configuration;
    this.persist({ ...rest, agents: this.configuration.agents.filter(agent => agent.endpoint !== endpoint), ...defaultEndpoint && defaultEndpoint !== endpoint ? { defaultEndpoint } : {} });
    this.forget(endpoint);
    Log.agent.info(`RemoteAgentDirectory.remove endpoint=${endpoint} count=${this.configuration.agents.length}`);
  }

  private forget(endpoint: string) {
    const retry = this.retries.get(endpoint);
    if (retry) clearTimeout(retry);
    this.retries.delete(endpoint);
    this.statuses.delete(endpoint);
    this.described.delete(endpoint);
    this.models.delete(endpoint);
    this.defaultModels.delete(endpoint);
    this.defaultThinkingLevels.delete(endpoint);
    this.clients.get(endpoint)?.close();
    this.clients.delete(endpoint);
  }

  private persist(next: RemoteAgentConfiguration) {
    this.write(next);
    this.configuration = next;
    this.changed?.();
  }

  private write(next: RemoteAgentConfiguration) {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = join(dirname(this.path), `.${basename(this.path)}.tmp`);
    writeFileSync(temporary, JSON.stringify(remoteAgentConfigurationJSON(next), null, 2) + "\n");
    renameSync(temporary, this.path);
  }

  async refreshAll() {
    await Promise.all(this.configuration.agents.map(agent => this.refresh(agent.endpoint)));
  }

  async refresh(endpoint: string, quietly = false) {
    if (!this.agent(endpoint)) return;
    if (!quietly) this.statuses.set(endpoint, { kind: "checking" });
    const client = this.client(endpoint);
    const current = () => this.clients.get(endpoint) === client && !!this.agent(endpoint);
    try {
      const description = await client.call("agent.describe", {}, 5000) as JSONObject | null;
      const implementation = description?.implementation as JSONObject | undefined;
      const online: RemoteAgentStatus = { kind: "online",
        implementation: typeof implementation?.name === "string" ? implementation.name : "agent",
        version: typeof implementation?.version === "string" ? implementation.version : "",
        machine: typeof description?.machine === "string" ? description.machine : URL.parse(endpoint)?.hostname ?? "",
        ...typeof description?.cwd === "string" ? { cwd: description.cwd } : {} };
      if (!current()) return;
      this.statuses.set(endpoint, online);
      this.described.set(endpoint, { status: online, at: performance.now() });
      try {
        const listing = await client.call("models.list", {}, 30000) as JSONObject | null;
        if (!current()) return;
        this.models.set(endpoint, (Array.isArray(listing?.models) ? listing.models : []).flatMap(value => RemoteAgentDirectory.model(value) ?? []));
        const model = RemoteAgentDirectory.reference(listing?.current);
        if (model) this.defaultModels.set(endpoint, model); else this.defaultModels.delete(endpoint);
        if (typeof listing?.thinkingLevel === "string") this.defaultThinkingLevels.set(endpoint, listing.thinkingLevel); else this.defaultThinkingLevels.delete(endpoint);
      } catch (error) {
        Log.agent.warning(`RemoteAgentDirectory.models failed endpoint=${endpoint} error=${errorText(error)}`);
      }
      Log.agent.info(`RemoteAgentDirectory.refresh endpoint=${endpoint} online=true models=${this.models.get(endpoint)?.length ?? 0}`);
    } catch (error) {
      if (!current()) return;
      this.statuses.set(endpoint, { kind: "offline", error: errorText(error) });
      Log.agent.info(`RemoteAgentDirectory.refresh endpoint=${endpoint} online=false error=${errorText(error)}`);
      if (client.isConnected) this.retry(endpoint);
    }
    this.changed?.();
  }

  private retry(endpoint: string) {
    if (this.retries.has(endpoint) || !this.agent(endpoint)) return;
    Log.agent.info(`RemoteAgentDirectory.retry endpoint=${endpoint}`);
    this.retries.set(endpoint, setTimeout(() => {
      this.retries.delete(endpoint);
      void this.refresh(endpoint, true);
    }, RemoteAgentClient.retryInterval));
  }

  displayName(endpoint: string) {
    const name = this.agent(endpoint)?.name;
    if (name) return name;
    const host = URL.parse(endpoint)?.hostname;
    if (!host) return endpoint;
    return host.endsWith(".ts.net") ? host.slice(0, host.indexOf(".")) : host;
  }

  machine(endpoint: string) {
    const status = this.statuses.get(endpoint);
    return status?.kind === "online" ? status.machine : undefined;
  }

  cwd(endpoint: string) {
    const status = this.statuses.get(endpoint);
    return status?.kind === "online" ? status.cwd : undefined;
  }

  agentNamed(name: string) {
    const wanted = name.trim().normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    return this.configuration.agents.find(agent => agent.name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase() === wanted);
  }

  modelName(reference: AgentModelReference | undefined, endpoint: string) {
    const wanted = reference ?? this.defaultModels.get(endpoint);
    return wanted && (this.models.get(endpoint)?.find(model => sameReference(model.reference, wanted))?.name ?? wanted.id);
  }

  model(reference: AgentModelReference | undefined, endpoint: string) {
    const wanted = reference ?? this.defaultModels.get(endpoint);
    return wanted ? this.models.get(endpoint)?.find(model => sameReference(model.reference, wanted)) : undefined;
  }

  static endpoint(input: string) {
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    const text = trimmed.includes("://") ? trimmed : `${trimmed.endsWith(".ts.net") || trimmed.includes(".ts.net:") ? "wss" : "ws"}://${trimmed}`;
    const url = URL.parse(text);
    const scheme = url?.protocol.slice(0, -1);
    if (!url || !scheme || !["ws", "wss"].includes(scheme) || !url.hostname) return undefined;
    const tailnet = url.hostname.endsWith(".ts.net");
    const port = url.port || (scheme === "ws" || tailnet ? String(defaultPort) : "");
    const path = url.pathname === "/" ? "" : url.pathname;
    return `${tailnet ? "wss" : scheme}://${url.host.replace(/:\d+$/, "")}${port ? `:${port}` : ""}${path}${url.search}`;
  }

  static reference(value: unknown): AgentModelReference | undefined {
    const fields = value as JSONObject | null | undefined;
    return typeof fields?.provider === "string" && typeof fields.id === "string" ? { provider: fields.provider, id: fields.id } : undefined;
  }

  static model(value: unknown): RemoteAgentModel | undefined {
    const reference = RemoteAgentDirectory.reference(value);
    if (!reference) return undefined;
    const fields = value as JSONObject;
    const reasoning = fields.reasoning === true;
    const levels = Array.isArray(fields.thinkingLevels) ? fields.thinkingLevels.filter((level): level is string => typeof level === "string") : undefined;
    return { reference, name: typeof fields.name === "string" ? fields.name : reference.id, reasoning,
      thinkingLevels: levels ?? (reasoning ? ["off", "minimal", "low", "medium", "high"] : ["off"]),
      ...typeof fields.contextWindow === "number" && Number.isInteger(fields.contextWindow) ? { contextWindow: fields.contextWindow } : {} };
  }
}
