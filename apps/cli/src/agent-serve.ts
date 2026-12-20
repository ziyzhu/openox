import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, open, readFile, realpath, rename, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import { Lexer, marked, type Tokens } from "marked";
import { Value } from "typebox/value";
import {
  AGENT_PROTOCOL_VERSION,
  AGENT_TURN_BUSY,
  AgentMethods,
  AGENT_FILE_BYTES,
  AGENT_FILE_READ_CHUNK_BYTES,
  AgentSchemas,
  type AgentContext,
  type AgentFileReadRequest,
  type AgentFileWriteRequest,
  type AgentMethodName,
  type AgentModel,
  type AgentContextLayout,
  type AgentForkRequest,
  type AgentModelRef,
  type AgentPromptNotification,
  type AgentPushRegistration,
  type AgentRepositoryCommitRequest,
  type AgentRepositoryDiffRequest,
  type AgentRepositoryStatusRequest,
  type AgentRepositorySwitchRequest,
  type AgentRespondRequest,
  type AgentTool,
} from "@openox/protocol/agent";
import { DEFAULT_EVENT_LIMITS, EventLog, type EventLimits } from "./agent-events.ts";
import { commitDiff, commitFiles, describeRepository, gitDirectories, repositoryChange, repositoryDiff, repositoryRoot, repositoryStatus, summarize, switchBranch, type GitRepository } from "./agent-git.ts";
import { agentLog } from "./agent-log.ts";
import { BRIDGE_ENVIRONMENT, ORIGIN_ENTRY, ORIGIN_ENVIRONMENT, writePiExtension } from "./agent-pi-extension.ts";
import { approvalArguments, exitMessage, PiProcess, piVersion, type Approval, type PiCommand, type PiExit, type PiRecord } from "./agent-pi.ts";
import type { PushKind } from "@openox/protocol/push";
import { PushRegistry } from "./agent-push.ts";
import { expandHome, SessionIndex, type Origin, type SessionSummary } from "./agent-sessions.ts";
import { SteerQueue } from "./agent-steers.ts";
import { admission, HEALTH_NAME, type Tailnet } from "./agent-tailscale.ts";
import { ToolBridge } from "./agent-tools.ts";

export type AgentSocket = ServerWebSocket<{ id: string; conversations: Set<string>; via: "loopback" | "tailnet" }>;
export type AgentServeOptions = {
  approval: Approval;
  pi: PiCommand;
  stateDirectory: string;
  port: number;
  tailnet?: Tailnet;
  idleCloseMs?: number;
  eventLimits?: EventLimits;
};

type RunState = "idle" | "running";
type ProcessState =
  | { kind: "stopped" }
  | { kind: "starting"; ready: Promise<PiProcess> }
  | { kind: "live"; pi: PiProcess; run: RunState };
type Conversation = {
  id: string;
  cwd: string;
  origin: Origin;
  context: AgentContext;
  tools: AgentTool[];
  profileTurnHost?: { socket: AgentSocket; messageId: string; context?: AgentContext; tools?: AgentTool[] };
  title: string | null;
  subscribers: Set<AgentSocket>;
  toolHosts: Set<AgentSocket>;
  process: ProcessState;
  prompts: Map<string, AgentPromptNotification>;
  activeTools: Set<string>;
  gitCommands: Map<string, string>;
  repositories: Map<string, GitRepository>;
  gitRefresh: Promise<void>;
  steering: number;
  steers: SteerQueue;
  events: EventLog;
  deliveries: Map<string, Promise<{ disposition: string }>>;
  reply: string;
  layout?: AgentContextLayout;
  idleTimer?: ReturnType<typeof setTimeout>;
};
type PiState = {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  isStreaming?: boolean;
  sessionId?: string;
  sessionName?: string;
};
type PiSessionEntry = { type: string; id: string; parentId: string | null; customType?: string; message?: { role?: unknown; timestamp?: unknown } };
type PiSessionManager = {
  getBranch(): PiSessionEntry[];
  getLeafId(): string | null;
  createBranchedSession(leafId: string): string | undefined;
  appendCustomEntry(customType: string, data: unknown): string;
  getSessionId(): string;
};
type ModelList = { models: AgentModel[]; current: AgentModelRef | null; thinkingLevel: string | null };
type Handler = (params: never, socket: AgentSocket) => Promise<unknown>;
type NewParams = { cwd?: string | null; model?: AgentModelRef | null; thinkingLevel?: string | null; context: AgentContext; tools: AgentTool[] };
type OpenParams = { id: string; context: AgentContext; tools: AgentTool[]; since?: number; runningToolCalls?: string[]; omitMessages?: boolean;
  pendingMessageId?: string; observe?: boolean };
type SendParams = {
  id: string;
  text: string;
  images?: { data: string; mimeType: string }[];
  delivery?: "prompt" | "steer" | "followUp";
  steerId?: string;
  messageId?: string;
  context?: AgentContext;
  tools?: AgentTool[];
  requireIdle?: boolean;
};

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const IDLE_CLOSE_MS = 10 * 60 * 1000;
const SOCKET_IDLE_SECONDS = 30;
const REMEMBERED_DELIVERIES = 32;
const STARTUP_TIMEOUT_MS = 120 * 1000;
const ABORT_TIMEOUT_MS = 5 * 1000;
const MODELS_CACHE_MS = 60 * 1000;
const PI_FAILURE = -32000;
const UNKNOWN_CONVERSATION = -32001;
const UNKNOWN_PROMPT = -32002;
const MISSING_REPOSITORY = -32003;

class Subscribed {
  readonly complete: (reply: (result: unknown) => void) => void;

  constructor(complete: (reply: (result: unknown) => void) => void) {
    this.complete = complete;
  }
}

class RPCError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class AgentServer {
  readonly url: string;
  private readonly conversations = new Map<string, Conversation>();
  private readonly tokens = new Map<string, string>();
  private readonly sessions = new SessionIndex();
  private readonly linkedPaths = new Map<string, { mtimeMs: number; size: number; paths: Set<string> }>();
  private readonly switchingRepositories = new Set<string>();
  private readonly delivering = new Map<string, number>();
  private readonly push: PushRegistry;
  private readonly bridge: ToolBridge;
  private readonly bridgeURL: string;
  private readonly server: ReturnType<typeof Bun.serve>;
  private models?: { at: number; value: ModelList };
  private modelsRefresh?: Promise<ModelList>;

  private readonly handlers: Record<AgentMethodName, Handler> = {
    "agent.describe": () => this.describe(),
    "models.list": () => this.listModels(),
    "conversations.list": () => this.listConversations(),
    "conversations.new": (params: NewParams, socket) => this.create(params, socket),
    "conversations.open": (params: OpenParams, socket) => this.open(params, socket),
    "conversations.close": (params: { id: string }, socket) => this.close(params.id, socket),
    "conversations.send": (params: SendParams, socket) => this.send(params, socket),
    "conversations.unsteer": (params: { id: string; steerIds: string[] }, socket) =>
      this.known(this.ownedConversation(params.id, socket)).steers.withdraw(() => this.runningPi(params.id), params.steerIds),
    "conversations.stop": (params: { id: string; expectedMessageId?: string }, socket) => this.stopConversation(params, socket),
    "conversations.respond": (params: AgentRespondRequest, socket) => this.respond({ ...params, id: this.ownedConversation(params.id, socket) }),
    "conversations.setModel": (params: { id: string; provider: string; model: string }, socket) =>
      this.command(this.ownedConversation(params.id, socket), "set_model", { provider: params.provider, modelId: params.model }),
    "conversations.setThinking": (params: { id: string; level: string }, socket) =>
      this.command(this.ownedConversation(params.id, socket), "set_thinking_level", { level: params.level }),
    "conversations.compact": (params: { id: string }, socket) => this.command(this.ownedConversation(params.id, socket), "compact"),
    "conversations.rename": (params: { id: string; title: string }) => this.rename(params.id, params.title),
    "conversations.fork": (params: AgentForkRequest) => this.fork(params),
    "conversations.context": async (params: { id: string }) => this.known(params.id).layout ?? { categories: [] },
    "files.write": (params: AgentFileWriteRequest) => this.writeFile(params),
    "files.read": (params: AgentFileReadRequest) => this.readFile(params),
    "repositories.status": (params: AgentRepositoryStatusRequest) => this.repositoryStatus(params),
    "repositories.diff": (params: AgentRepositoryDiffRequest) => this.repositoryDiff(params),
    "repositories.commit": (params: AgentRepositoryCommitRequest) => this.repositoryCommit(params),
    "repositories.switch": (params: AgentRepositorySwitchRequest) => this.switchRepositoryBranch(params),
    "notifications.register": (params: AgentPushRegistration) => this.push.register(params).then(() => ({})),
    "notifications.unregister": (params: { token: string }) => this.push.unregister(params.token).then(() => ({})),
  };

  private readonly options: AgentServeOptions;
  private readonly version: string;
  private readonly extensionPath: string;
  private readonly home: string;

  private constructor(options: AgentServeOptions, version: string, extensionPath: string, push: PushRegistry, home: string) {
    this.options = options;
    this.version = version;
    this.extensionPath = extensionPath;
    this.push = push;
    this.home = home;
    this.bridge = new ToolBridge((token) => {
      const conversation = this.conversations.get(this.tokens.get(token) ?? "");
      return conversation && { id: conversation.id, context: this.context(conversation), tools: conversation.profileTurnHost?.tools ?? conversation.tools, host: () => {
        const pinned = conversation.profileTurnHost;
        return pinned ? conversation.subscribers.has(pinned.socket) ? pinned.socket : undefined : [...conversation.toolHosts].at(-1);
      }, recordLayout: layout => { conversation.layout = layout; } };
    });
    this.bridgeURL = this.bridge.start();
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: options.port,
      fetch: (request, server) => {
        const admitted = admission(request.headers, server.port ?? options.port, options.tailnet);
        if (admitted.kind === "rejected") {
          agentLog("connection.rejected", { reason: admitted.reason, path: new URL(request.url).pathname });
          return new Response("Forbidden", { status: 403 });
        }
        if (request.method === "GET" && new URL(request.url).pathname === "/health") {
          return Response.json({ name: HEALTH_NAME, protocol: AGENT_PROTOCOL_VERSION });
        }
        const data = { id: Bun.randomUUIDv7(), conversations: new Set<string>(), via: admitted.via };
        if (server.upgrade(request, { data })) return undefined;
        return new Response("ox agent serve accepts WebSocket JSON-RPC connections", { status: 426 });
      },
      websocket: {
        data: {} as AgentSocket["data"],
        idleTimeout: SOCKET_IDLE_SECONDS,
        open: (socket) => agentLog("connection.open", { connection: socket.data.id, via: socket.data.via }),
        message: (socket, message) => this.receive(socket, typeof message === "string" ? message : new TextDecoder().decode(message)),
        close: (socket, code) => this.disconnect(socket, code),
      },
    });
    this.url = `ws://127.0.0.1:${this.server.port}`;
  }

  static async start(options: AgentServeOptions): Promise<AgentServer> {
    const push = new PushRegistry(options.stateDirectory);
    const [version, extensionPath, home] = await Promise.all([piVersion(options.pi), writePiExtension(options.stateDirectory), realpath(homedir()), push.load()]);
    const server = new AgentServer(options, version, extensionPath, push, home);
    agentLog("serve.start", { url: server.url, tailnet: options.tailnet !== undefined, pi: version, piSource: options.pi.source, piExecutable: options.pi.argv[0], approval: options.approval });
    return server;
  }

  async stop(): Promise<void> {
    void this.server.stop(true);
    this.bridge.stop();
    const processes = [...this.conversations.values()].flatMap((conversation) => conversation.process.kind === "live" ? [conversation.process.pi] : []);
    await Promise.all(processes.map((pi) => pi.shutdown()));
    agentLog("serve.stop", { processes: processes.length });
  }

  private receive(socket: AgentSocket, raw: string): void {
    let message: unknown;
    try { message = JSON.parse(raw); }
    catch {
      this.reply(socket, null, { error: { code: -32700, message: "Parse error: message is not JSON" } });
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message) || (message as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
      this.reply(socket, null, { error: { code: -32600, message: "Invalid request: expected one JSON-RPC 2.0 object" } });
      return;
    }
    const value = message as Record<string, unknown>;
    const hasId = typeof value.id === "string" || typeof value.id === "number";
    if (typeof value.method === "string" && hasId) void this.request(socket, value.id as string | number, value.method, value.params);
    else if (typeof value.method === "string") this.notification(socket, value.method, value.params);
    else if (hasId) this.bridge.receiveResponse(socket, value);
    else this.reply(socket, null, { error: { code: -32600, message: "Invalid request: missing method" } });
  }

  private async request(socket: AgentSocket, id: string | number, method: string, params: unknown): Promise<void> {
    const started = performance.now();
    const conversation = params && typeof params === "object" && typeof (params as { id?: unknown }).id === "string" ? (params as { id: string }).id : undefined;
    try {
      const result = await this.dispatch(socket, method, params ?? {});
      if (result instanceof Subscribed) result.complete((value) => this.reply(socket, id, { result: value }));
      else this.reply(socket, id, { result });
      const created = method === "conversations.new" ? (result as { id: string }).id : undefined;
      agentLog("rpc.call", { connection: socket.data.id, method, conversation: conversation ?? created, durationMs: Math.round(performance.now() - started), ok: true });
    } catch (error) {
      const code = error instanceof RPCError ? error.code : PI_FAILURE;
      const message = (error as Error).message;
      this.reply(socket, id, { error: { code, message } });
      agentLog("rpc.call", { connection: socket.data.id, method, conversation, durationMs: Math.round(performance.now() - started), ok: false, code, error: message });
    }
  }

  private async dispatch(socket: AgentSocket, method: string, params: unknown): Promise<unknown> {
    if (!Object.hasOwn(this.handlers, method)) throw new RPCError(-32601, `Method not found: ${method}`);
    const name = method as AgentMethodName;
    const schema = AgentSchemas[AgentMethods[name].params];
    if (!Value.Check(AgentSchemas, schema, params)) {
      const [first] = Value.Errors(AgentSchemas, schema, params);
      throw new RPCError(-32602, `Invalid ${method} params${first ? `: ${first.instancePath || "/"} ${first.message}` : ""}`);
    }
    return await (this.handlers[name] as (params: unknown, socket: AgentSocket) => Promise<unknown>)(params, socket);
  }

  private notification(socket: AgentSocket, method: string, params: unknown): void {
    if (method === "tools.progress" && Value.Check(AgentSchemas, AgentSchemas.AgentToolProgressNotification, params)) {
      this.bridge.receiveProgress(params as { id: string; toolCallId: string; message: string });
    } else {
      agentLog("rpc.notification_ignored", { connection: socket.data.id, method });
    }
  }

  private reply(socket: AgentSocket, id: string | number | null, body: { result: unknown } | { error: { code: number; message: string } }): void {
    this.sendText(socket, JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  }

  private sendText(socket: AgentSocket, text: string): void {
    if (socket.readyState !== WebSocket.OPEN || socket.send(text) !== 0) return;
    agentLog("connection.dropped_message", { connection: socket.data.id, bytes: text.length });
    socket.terminate();
  }

  private notify(conversation: Conversation, method: string, params: Record<string, unknown>): void {
    if (!conversation.subscribers.size) return;
    const text = JSON.stringify({ jsonrpc: "2.0", method, params });
    for (const socket of conversation.subscribers) this.sendText(socket, text);
  }

  private disconnect(socket: AgentSocket, code: number): void {
    agentLog("connection.close", { connection: socket.data.id, code, conversations: socket.data.conversations.size });
    this.bridge.socketClosed(socket);
    for (const id of socket.data.conversations) {
      const conversation = this.conversations.get(id);
      if (conversation) this.unsubscribe(conversation, socket);
    }
  }

  private async describe() {
    return {
      implementation: { name: "pi", version: this.version },
      machine: hostname(),
      cwd: this.home,
      protocols: { agent: [AGENT_PROTOCOL_VERSION] },
      methods: Object.keys(this.handlers),
      scopedProfileTurns: true,
      scopedTurnStop: true,
    };
  }

  async signedInProviders(): Promise<number | undefined> {
    try { return new Set((await this.listModels()).models.map((model) => model.provider)).size; }
    catch (error) {
      agentLog("serve.providers_unknown", { error: (error as Error).message });
      return undefined;
    }
  }

  private listModels() {
    if (!this.modelsRefresh && (!this.models || Date.now() - this.models.at > MODELS_CACHE_MS)) {
      const refresh = this.fetchModels();
      this.modelsRefresh = refresh;
      void refresh.then(
        (value) => { this.models = { at: Date.now(), value }; },
        (error: Error) => agentLog("models.refresh_failed", { error: error.message, stale: this.models !== undefined }),
      ).finally(() => { this.modelsRefresh = undefined; });
    }
    return this.models ? Promise.resolve(this.models.value) : this.modelsRefresh!;
  }

  private async fetchModels(): Promise<ModelList> {
    const pi = new PiProcess(this.options.pi, ["--no-session", ...approvalArguments(this.options.approval)], { cwd: this.home, label: "models" }, () => {});
    try {
      const [available, state] = await withTimeout(
        Promise.all([pi.command<{ models: Record<string, unknown>[] }>("get_available_models"), pi.command<PiState>("get_state")]),
        STARTUP_TIMEOUT_MS,
        "pi did not report its models in time",
      );
      return { models: withSnapshotNames(available.models.map(toAgentModel)), current: modelRef(state.model), thinkingLevel: state.thinkingLevel ?? null };
    } finally {
      void pi.shutdown();
    }
  }

  private async listConversations() {
    const files = await this.sessions.list();
    const known = new Set(files.map((file) => file.id));
    const rows = files.map((file) => this.row(file.id, file.cwd, file.title, file.origin, file.updatedAt));
    for (const conversation of this.conversations.values()) {
      if (!known.has(conversation.id) && conversation.process.kind !== "stopped") rows.push(this.row(conversation.id, conversation.cwd, "", conversation.origin, new Date().toISOString()));
    }
    rows.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return { conversations: rows };
  }

  private row(id: string, cwd: string, fileTitle: string, origin: Origin, updatedAt: string) {
    const conversation = this.conversations.get(id);
    return {
      id,
      title: conversation?.title ?? fileTitle,
      cwd,
      state: conversation && this.runState(conversation) === "running" ? "running" as const : "idle" as const,
      origin: conversation?.origin ?? origin,
      updatedAt,
    };
  }

  private async create(params: NewParams, socket: AgentSocket) {
    const id = Bun.randomUUIDv7();
    const cwd = params.cwd ? await this.folder(params.cwd) : this.home;
    const conversation = this.register(id, cwd, "ox", params.context, params.tools.map(canonical), null);
    this.subscribe(conversation, socket);
    try {
      const pi = await this.launch(conversation, ["--session-id", id], { [ORIGIN_ENVIRONMENT]: "ox" });
      const model = params.model;
      if (model) await pi.command("set_model", { provider: model.provider, modelId: model.id });
      if (params.thinkingLevel) await pi.command("set_thinking_level", { level: params.thinkingLevel });
      const state = await pi.command<PiState>("get_state");
      if (state.sessionId !== id) throw new Error(`pi started conversation ${state.sessionId ?? "unknown"} instead of ${id}`);
      return { id, model: modelRef(state.model), cwd };
    } catch (error) {
      if (conversation.process.kind === "live") await conversation.process.pi.shutdown();
      this.conversations.delete(id);
      throw error;
    }
  }

  private async open(params: OpenParams, socket: AgentSocket) {
    let conversation = this.conversations.get(params.id);
    if (conversation) {
      if (!params.observe && !conversation.profileTurnHost) {
        conversation.context = params.context;
        conversation.tools = params.tools.map(canonical);
      }
    } else {
      const file = await this.sessions.find(params.id);
      if (!file) throw new RPCError(UNKNOWN_CONVERSATION, `Unknown conversation ${params.id}`);
      conversation = this.register(params.id, file.cwd, file.origin, params.observe ? { sections: {} } : params.context,
        params.observe ? [] : params.tools.map(canonical), file.title || null);
      void this.restoreRepositories(conversation, file).catch(() => agentLog("git.restore_failed", { conversation: params.id }));
    }
    const opened = conversation;
    clearTimeout(opened.idleTimer);
    const transcript = params.omitMessages !== true && (params.since === undefined || !opened.events.covers(params.since));
    const [{ messages }, state] = await this.ensure(opened)
      .then((pi) => Promise.all([transcript ? pi.command<{ messages: unknown[] }>("get_messages") : { messages: [] }, pi.command<PiState>("get_state")]))
      .catch((error: Error) => {
        this.scheduleIdleClose(opened);
        throw error;
      });
    return new Subscribed((reply) => {
      const replay = opened.events.since(params.since ?? opened.events.seq);
      reply({
        messages,
        state: this.runState(opened) === "running" ? "running" : "idle",
        model: modelRef(state.model),
        thinkingLevel: state.thinkingLevel ?? null,
        title: opened.title,
        seq: replay.seq,
        replay: params.since === undefined ? undefined : replay.replay,
        delivered: params.pendingMessageId === undefined ? undefined : opened.deliveries.has(params.pendingMessageId),
        repositories: opened.repositories.size ? [...opened.repositories.values()] : undefined,
      });
      for (const text of replay.texts) this.sendText(socket, text);
      const pinned = opened.profileTurnHost;
      if (pinned && pinned.messageId === params.pendingMessageId && !opened.subscribers.has(pinned.socket)) pinned.socket = socket;
      this.subscribe(opened, socket, !params.observe && !pinned);
      if (pinned ? pinned.socket === socket : !params.observe) {
        this.bridge.attached(opened.id, socket);
        if (params.runningToolCalls) this.bridge.reconcile(opened.id, socket, params.runningToolCalls);
      }
      if (!pinned || pinned.socket === socket) {
        for (const prompt of opened.prompts.values()) this.sendText(socket, JSON.stringify({ jsonrpc: "2.0", method: "conversations.prompt", params: prompt }));
      }
      if (params.since !== undefined) agentLog("conversation.replay", { connection: socket.data.id, conversation: opened.id, events: replay.texts.length, replay: replay.replay, transcript });
    });
  }

  private async folder(requested: string): Promise<string> {
    const path = await realpath(resolve(this.home, expandHome(requested))).catch(() => undefined);
    const directory = path && await stat(path).then((info) => info.isDirectory(), () => false);
    if (!path || !directory) throw new RPCError(-32602, "folder does not exist");
    return path;
  }

  private context(conversation: Conversation): AgentContext {
    const workspace = [
      `Working folder on ${hostname()}: ${conversation.cwd}. Create files here unless the user names another place. To show the user a file on this Mac, link its absolute or working-folder path in your reply with ![title](path) or [title](path); Ox downloads it into the conversation.`,
      "Search with mdfind or a named folder rather than walking the home folder; iCloud Drive and cloud storage files may download slowly.",
    ].join("\n\n");
    return { sections: { ...(conversation.profileTurnHost?.context ?? conversation.context).sections, ox_agent_workspace: workspace } };
  }

  private async close(id: string, socket: AgentSocket) {
    const conversation = this.conversations.get(id);
    if (conversation) this.unsubscribe(conversation, socket);
    return {};
  }

  private send(params: SendParams, socket: AgentSocket): Promise<{ disposition: string }> {
    const conversation = this.known(params.id);
    const messageId = params.messageId;
    if (messageId === undefined) return this.deliver(conversation, params, socket);
    const delivered = conversation.deliveries.get(messageId);
    if (delivered) {
      agentLog("conversation.send_repeated", { conversation: conversation.id });
      return delivered;
    }
    const delivery = this.deliver(conversation, params, socket);
    conversation.deliveries.set(messageId, delivery);
    delivery.catch(() => conversation.deliveries.delete(messageId));
    for (const oldest of conversation.deliveries.keys()) {
      if (conversation.deliveries.size <= REMEMBERED_DELIVERIES) break;
      conversation.deliveries.delete(oldest);
    }
    return delivery;
  }

  private async deliver(conversation: Conversation, params: SendParams, socket: AgentSocket): Promise<{ disposition: string }> {
    if (params.requireIdle && (!params.messageId || params.delivery !== undefined && params.delivery !== "prompt")) {
      throw new RPCError(-32602, "A scoped Profile turn requires a message ID and an immediate prompt");
    }
    for (const root of this.switchingRepositories) {
      if (this.usesRepository(conversation, root)) throw new RPCError(-32602, "Wait for the agent to finish switching branches");
    }
    const id = conversation.id;
    const idle = this.runState(conversation) !== "running" && !this.delivering.has(id);
    if (params.requireIdle && (this.runState(conversation) === "running" || this.delivering.has(id) || conversation.profileTurnHost) ||
        conversation.profileTurnHost && conversation.profileTurnHost.socket !== socket) {
      throw new RPCError(params.requireIdle ? AGENT_TURN_BUSY : -32602, "Wait for the Agent to finish the current Profile turn");
    }
    const pinned = params.requireIdle && params.messageId ? { socket, messageId: params.messageId, context: params.context, tools: params.tools?.map(canonical) } : undefined;
    if (pinned) {
      conversation.profileTurnHost = pinned;
      this.subscribe(conversation, socket, false);
    }
    this.delivering.set(id, (this.delivering.get(id) ?? 0) + 1);
    try {
      if (!pinned && !conversation.profileTurnHost) {
        this.subscribe(conversation, socket, idle && (params.delivery === undefined || params.delivery === "prompt"));
        if (params.context) conversation.context = params.context;
        if (params.tools) conversation.tools = params.tools.map(canonical);
      }
      const images = params.images?.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
      if (params.delivery === "steer") {
        return await conversation.steers.send(() => this.runningPi(id), { id: params.steerId, message: params.text, images });
      }
      const pi = await this.ensure(conversation);
      const command = params.delivery === "followUp" ? "follow_up" : "prompt";
      const data = await pi.command<{ disposition?: string } | undefined>(command, { message: params.text, images });
      if (data?.disposition === "handled" && conversation.profileTurnHost === pinned) conversation.profileTurnHost = undefined;
      return { disposition: data?.disposition ?? "queued" };
    } catch (error) {
      if (conversation.profileTurnHost === pinned) conversation.profileTurnHost = undefined;
      throw error;
    } finally {
      const count = (this.delivering.get(id) ?? 1) - 1;
      if (count) this.delivering.set(id, count);
      else this.delivering.delete(id);
    }
  }

  private async readFile(params: AgentFileReadRequest) {
    const session = await this.sessions.find(params.id);
    if (!session) throw new RPCError(UNKNOWN_CONVERSATION, `Conversation ${params.id} has no saved history`);
    const path = resolve(session.cwd, expandHome(params.path));
    if (!(await this.linked(session, path))) {
      agentLog("files.read.rejected", { conversation: params.id, reason: "unlinked" });
      throw new RPCError(-32602, "files.read only serves files an assistant message in this conversation linked to");
    }
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) throw new RPCError(-32602, "files.read path is not a file");
    if (info.size > AGENT_FILE_BYTES) throw new RPCError(-32602, "files.read file is too large");
    if (params.offset > info.size) throw new RPCError(-32602, "files.read offset is past the end of the file");
    const chunk = Buffer.alloc(Math.min(AGENT_FILE_READ_CHUNK_BYTES, info.size - params.offset));
    const handle = await open(path, "r");
    try {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, params.offset);
      const current = await handle.stat();
      if (bytesRead !== chunk.length || !current.isFile() || current.ino !== info.ino || current.dev !== info.dev ||
          current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
        throw new RPCError(-32602, "The file changed during the read");
      }
    } finally {
      await handle.close();
    }
    if (params.offset + chunk.length === info.size) agentLog("files.read", { conversation: params.id, bytes: info.size });
    const revision = createHash("sha256").update(JSON.stringify([info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs])).digest("hex");
    return { size: info.size, modifiedMs: Math.floor(info.mtimeMs), revision, data: chunk.toString("base64") };
  }

  private async linked(session: SessionSummary, path: string): Promise<boolean> {
    const id = session.id;
    const info = await stat(session.path).catch(() => undefined);
    if (!info) return false;
    const cached = this.linkedPaths.get(id);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.paths.has(path);
    const paths = assistantLinks(await readFile(session.path, "utf8"), session.cwd);
    this.linkedPaths.set(id, { mtimeMs: info.mtimeMs, size: info.size, paths });
    return paths.has(path);
  }

  private async writeFile(params: AgentFileWriteRequest) {
    this.known(params.id);
    if (basename(params.id) !== params.id || basename(params.name) !== params.name || params.name.startsWith(".")) {
      throw new RPCError(-32602, "files.write needs a plain conversation id and file name");
    }
    const chunk = Buffer.from(params.data, "base64");
    const end = params.offset + chunk.length;
    if (end > params.size) throw new RPCError(-32602, "files.write chunk ends past size");
    const directory = join(this.options.stateDirectory, "conversations", params.id);
    const path = join(directory, params.name);
    const partial = `${path}.part`;
    await mkdir(directory, { recursive: true });
    const written = params.offset === 0 ? 0 : await stat(partial).then((info) => info.size, () => -1);
    if (written !== params.offset) throw new RPCError(-32602, "files.write chunk is out of order; restart at offset 0");
    const handle = await open(partial, params.offset === 0 ? "w" : "r+");
    try {
      await handle.write(chunk, 0, chunk.length, params.offset);
    } finally {
      await handle.close();
    }
    if (end < params.size) return {};
    await rename(partial, path);
    agentLog("files.write", { conversation: params.id, bytes: params.size });
    return { path };
  }

  private stopConversation(params: { id: string; expectedMessageId?: string }, socket: AgentSocket) {
    const id = this.ownedConversation(params.id, socket);
    if (params.expectedMessageId !== undefined && this.known(id).profileTurnHost?.messageId !== params.expectedMessageId) {
      throw new RPCError(-32602, "The Profile turn to stop is no longer running");
    }
    return this.abort(id);
  }

  private async abort(id: string) {
    const process = this.conversations.get(id)?.process;
    if (process?.kind !== "live") return {};
    const started = performance.now();
    try {
      await withTimeout(process.pi.command("abort"), ABORT_TIMEOUT_MS, "pi did not stop in time");
    } catch (error) {
      agentLog("pi.abort_failed", { conversation: id, pid: process.pi.pid, durationMs: Math.round(performance.now() - started), error: (error as Error).message });
      void process.pi.shutdown();
    }
    return {};
  }

  private async respond(params: AgentRespondRequest) {
    const conversation = this.known(params.id);
    if (!conversation.prompts.has(params.promptId)) throw new RPCError(UNKNOWN_PROMPT, `Unknown prompt ${params.promptId}`);
    const pi = await this.ensure(conversation);
    const answer = params.cancelled ? { cancelled: true }
      : params.confirmed !== undefined ? { confirmed: params.confirmed }
      : params.value !== undefined ? { value: params.value }
      : undefined;
    if (!answer) throw new RPCError(-32602, "conversations.respond needs value, confirmed or cancelled");
    pi.write({ type: "extension_ui_response", id: params.promptId, ...answer });
    conversation.prompts.delete(params.promptId);
    return {};
  }

  private async rename(id: string, title: string) {
    await this.command(id, "set_session_name", { name: title });
    this.retitle(this.known(id), title);
    return {};
  }

  private async fork(params: AgentForkRequest) {
    const source = await this.sessions.find(params.id);
    if (!source) throw new RPCError(UNKNOWN_CONVERSATION, `Conversation ${params.id} has no saved history`);
    const { SessionManager } = await import("@earendil-works/pi-coding-agent" as string) as { SessionManager: { open(path: string, sessionDir: string, cwd: string): PiSessionManager } };
    const manager = SessionManager.open(source.path, dirname(source.path), source.cwd);
    const branch = manager.getBranch();
    const message = (entry: PiSessionEntry) => entry.type === "message" ? entry.message : undefined;
    const kept = branch.findIndex((entry) => message(entry)?.role === "assistant" && message(entry)?.timestamp === params.through);
    if (kept === -1) throw new RPCError(-32602, "conversations.fork found no reply with that timestamp on the conversation's current branch");
    const next = branch.slice(kept + 1).find((entry) => message(entry)?.role === "user");
    const leaf = next ? next.parentId : manager.getLeafId();
    if (!leaf || !manager.createBranchedSession(leaf)) throw new RPCError(PI_FAILURE, "pi could not copy the conversation");
    const path = manager.getBranch();
    if (!path.some((entry) => entry.type === "custom" && entry.customType === ORIGIN_ENTRY)) manager.appendCustomEntry(ORIGIN_ENTRY, { origin: "ox" });
    const id = manager.getSessionId();
    agentLog("conversation.fork", { conversation: params.id, fork: id, entries: path.length, latest: next === undefined });
    return { id, cwd: source.cwd };
  }

  private async command(id: string, type: string, fields: Record<string, unknown> = {}) {
    const pi = await this.ensure(this.known(id));
    await pi.command(type, fields);
    return {};
  }

  private known(id: string): Conversation {
    const conversation = this.conversations.get(id);
    if (!conversation) throw new RPCError(UNKNOWN_CONVERSATION, `Conversation ${id} is not open; call conversations.open first`);
    return conversation;
  }

  private ownedConversation(id: string, socket: AgentSocket) {
    const pinned = this.known(id).profileTurnHost;
    if (pinned && pinned.socket !== socket) throw new RPCError(-32602, "Only the client running this Profile turn can change it");
    return id;
  }

  private register(id: string, cwd: string, origin: Origin, context: AgentContext, tools: AgentTool[], title: string | null): Conversation {
    const conversation: Conversation = {
      id, cwd, origin, context, tools, title, subscribers: new Set(), toolHosts: new Set(), process: { kind: "stopped" }, prompts: new Map(), activeTools: new Set(), steering: 0,
      gitCommands: new Map(), repositories: new Map(), gitRefresh: Promise.resolve(),
      steers: new SteerQueue(id),
      events: new EventLog(this.options.eventLimits ?? DEFAULT_EVENT_LIMITS), deliveries: new Map(), reply: "",
    };
    this.conversations.set(id, conversation);
    return conversation;
  }

  private subscribe(conversation: Conversation, socket: AgentSocket, toolHost = true): void {
    if (socket.readyState !== WebSocket.OPEN) {
      agentLog("conversation.subscribe_closed", { connection: socket.data.id, conversation: conversation.id });
      this.scheduleIdleClose(conversation);
      return;
    }
    clearTimeout(conversation.idleTimer);
    conversation.subscribers.delete(socket);
    conversation.subscribers.add(socket);
    if (toolHost) {
      conversation.toolHosts.delete(socket);
      conversation.toolHosts.add(socket);
    }
    socket.data.conversations.add(conversation.id);
  }

  private unsubscribe(conversation: Conversation, socket: AgentSocket): void {
    conversation.subscribers.delete(socket);
    conversation.toolHosts.delete(socket);
    socket.data.conversations.delete(conversation.id);
    this.scheduleIdleClose(conversation);
  }

  private scheduleIdleClose(conversation: Conversation): void {
    clearTimeout(conversation.idleTimer);
    const process = conversation.process;
    if (conversation.subscribers.size || process.kind !== "live" || process.run !== "idle") return;
    conversation.idleTimer = setTimeout(() => {
      if (conversation.subscribers.size || conversation.process !== process || process.run !== "idle") return;
      agentLog("pi.idle_close", { conversation: conversation.id, pid: process.pi.pid, seq: conversation.events.seq });
      conversation.events.clear();
      this.bridge.forget(conversation.id);
      void process.pi.shutdown();
    }, this.options.idleCloseMs ?? IDLE_CLOSE_MS);
  }

  private runState(conversation: Conversation): RunState | "exited" {
    const process = conversation.process;
    if (process.kind === "live") return process.run;
    return process.kind === "starting" ? "idle" : "exited";
  }

  private async ensure(conversation: Conversation): Promise<PiProcess> {
    const process = conversation.process;
    if (process.kind === "live") return process.pi;
    if (process.kind === "starting") return await process.ready;
    const file = await this.sessions.find(conversation.id);
    if (!file) throw new RPCError(UNKNOWN_CONVERSATION, `Conversation ${conversation.id} has no saved history and is no longer running`);
    return await this.launch(conversation, ["--session", file.path]);
  }

  private launch(conversation: Conversation, sessionArguments: string[], env: Record<string, string> = {}): Promise<PiProcess> {
    const token = randomBytes(32).toString("hex");
    const pi: PiProcess = new PiProcess(
      this.options.pi,
      [...sessionArguments, "-e", this.extensionPath, ...approvalArguments(this.options.approval)],
      { cwd: conversation.cwd, env: { ...env, [BRIDGE_ENVIRONMENT]: `${this.bridgeURL}/${token}` }, label: conversation.id },
      (record) => this.receivePi(conversation, pi, record),
    );
    this.tokens.set(token, conversation.id);
    void pi.exited.then((exit) => this.exited(conversation, pi, token, exit));
    const ready = withTimeout(pi.command<PiState>("get_state"), STARTUP_TIMEOUT_MS, "pi did not start in time").then((state) => {
      if (conversation.process.kind === "starting" && conversation.process.ready === ready) {
        conversation.process = { kind: "live", pi, run: state.isStreaming ? "running" : "idle" };
      }
      if (state.sessionName) conversation.title = state.sessionName;
      this.scheduleIdleClose(conversation);
      return pi;
    }, async (error) => {
      await pi.shutdown();
      throw error;
    });
    conversation.process = { kind: "starting", ready };
    return ready;
  }

  private exited(conversation: Conversation, pi: PiProcess, token: string, exit: PiExit): void {
    this.tokens.delete(token);
    const process = conversation.process;
    const current = process.kind === "live" ? process.pi === pi : process.kind === "starting";
    if (!current) return;
    clearTimeout(conversation.idleTimer);
    conversation.process = { kind: "stopped" };
    conversation.profileTurnHost = undefined;
    conversation.prompts.clear();
    conversation.activeTools.clear();
    conversation.gitCommands.clear();
    conversation.steers.reset();
    const error = exit.requested ? undefined : exitMessage(exit);
    this.notify(conversation, "conversations.changed", { id: conversation.id, state: "exited", title: conversation.title, error });
    if (error) this.pushUnwatched(conversation, "failed", error);
  }

  private receivePi(conversation: Conversation, pi: PiProcess, record: PiRecord): void {
    if (record.type === "extension_ui_request") {
      this.extensionRequest(conversation, record);
      return;
    }
    if (record.type === "entry_appended" && (record.entry as { customType?: unknown } | undefined)?.customType === ORIGIN_ENTRY) return;
    conversation.steers.observe(record);
    this.publish(conversation, record);
    this.observeGit(conversation, record);
    if (record.type === "agent_start") this.setRun(conversation, pi, "running");
    else if (record.type === "agent_settled") this.settle(conversation, pi);
    else if (record.type === "queue_update") this.queued(conversation, pi, Array.isArray(record.steering) ? record.steering.length : 0);
    else if (record.type === "session_info_changed") this.retitle(conversation, typeof record.name === "string" ? record.name : null);
    else if (record.type === "tool_execution_start") conversation.activeTools.add(String(record.toolCallId));
    else if (record.type === "tool_execution_end") conversation.activeTools.delete(String(record.toolCallId));
    else if (record.type === "message_end") conversation.reply = assistantText(record)?.replace(/\s+/g, " ") ?? conversation.reply;
  }

  private publish(conversation: Conversation, record: PiRecord): void {
    const text = conversation.events.append((seq) => JSON.stringify({ jsonrpc: "2.0", method: "conversations.event", params: { id: conversation.id, seq, event: record } }));
    for (const socket of conversation.subscribers) this.sendText(socket, text);
  }

  private observeGit(conversation: Conversation, record: PiRecord): void {
    const id = String(record.toolCallId);
    if (record.type === "tool_execution_start" && record.toolName === "bash") {
      const command = (record.args as { command?: unknown } | undefined)?.command;
      if (typeof command === "string" && /\bgit\b/.test(command)) conversation.gitCommands.set(id, command);
      return;
    }
    if (record.type !== "tool_execution_end") return;
    const command = conversation.gitCommands.get(id);
    conversation.gitCommands.delete(id);
    void this.refreshRepositories(conversation, command);
  }

  private async refreshRepositories(conversation: Conversation, command?: string): Promise<void> {
    if (command !== undefined) await this.rememberRepositories(conversation, gitDirectories(command, conversation.cwd));
    if (conversation.repositories.size === 0) return;
    conversation.gitRefresh = conversation.gitRefresh.then(() => this.publishSummaries(conversation));
    await conversation.gitRefresh;
  }

  private async restoreRepositories(conversation: Conversation, file: SessionSummary) {
    const directories = new Set(bashCommands(await readFile(file.path, "utf8")).flatMap(command => gitDirectories(command, file.cwd)));
    await this.rememberRepositories(conversation, directories);
    await this.refreshRepositories(conversation);
  }

  private async rememberRepositories(conversation: Conversation, directories: Iterable<string>) {
    for (const directory of directories) {
      if (this.conversations.get(conversation.id) !== conversation) return;
      const repository = await describeRepository(directory);
      if (!repository || conversation.repositories.has(repository.root)) continue;
      conversation.repositories.set(repository.root, repository);
      agentLog("git.repository", { conversation: conversation.id, name: repository.name, remote: repository.remote !== undefined });
    }
  }

  private async publishSummaries(conversation: Conversation): Promise<void> {
    for (const repository of [...conversation.repositories.values()]) {
      const status = await repositoryStatus(repository.root);
      if (!status) {
        this.forgetRepository(conversation, repository.root);
        continue;
      }
      const summary = summarize(status);
      if (repository.summary && sameSummary(repository.summary, summary)) continue;
      repository.summary = summary;
      this.publish(conversation, { type: "git_repository", repository });
    }
  }

  private forgetRepository(conversation: Conversation, root: string): void {
    if (!conversation.repositories.delete(root)) return;
    agentLog("git.repository.removed", { conversation: conversation.id });
    this.publish(conversation, { type: "git_repository_removed", root });
  }

  private async repositoryStatus(params: AgentRepositoryStatusRequest) {
    const root = resolve(expandHome(params.root));
    const conversation = this.conversations.get(params.id);
    const status = await repositoryStatus(root);
    if (!status) {
      if (conversation) this.forgetRepository(conversation, root);
      throw new RPCError(MISSING_REPOSITORY, "repositories.status root is no longer a git repository");
    }
    if (!(await this.usedRepository(params.id, root))) {
      agentLog("repositories.status.rejected", { conversation: params.id });
      throw new RPCError(-32602, "repositories.status only reports repositories this conversation ran git in");
    }
    if (conversation && !conversation.repositories.has(root)) {
      const repository = await describeRepository(root);
      if (repository) conversation.repositories.set(root, repository);
    }
    const known = conversation?.repositories.get(root);
    if (known) known.summary = summarize(status);
    return status;
  }

  private async repositoryDiff(params: AgentRepositoryDiffRequest) {
    const root = resolve(expandHome(params.root));
    if (!(await this.usedRepository(params.id, root))) throw new RPCError(-32602, "repositories.diff only reads repositories this conversation ran git in");
    const absolute = resolve(root, params.path);
    if (absolute === root || !withinRepository(root, absolute)) throw new RPCError(-32602, "repositories.diff path is outside the repository");
    if (typeof params.commit === "string") {
      const sha = await this.localCommit(root, params.commit);
      if (!(await commitFiles(root, sha))?.files.some((file) => file.path === params.path)) throw new RPCError(-32602, "repositories.diff path is not changed in this commit");
      const diff = await commitDiff(root, sha, params.path);
      if (!diff) throw new RPCError(PI_FAILURE, "git show failed");
      return diff;
    }
    const change = await repositoryChange(root, params.path);
    if (!change) throw new RPCError(-32602, "repositories.diff path has no pending change");
    const diff = await repositoryDiff(root, params.path, change.status === "?");
    if (!diff) throw new RPCError(PI_FAILURE, "git diff failed");
    return diff;
  }

  private async repositoryCommit(params: AgentRepositoryCommitRequest) {
    const root = resolve(expandHome(params.root));
    if (!(await this.usedRepository(params.id, root))) throw new RPCError(-32602, "repositories.commit only reads repositories this conversation ran git in");
    const files = await commitFiles(root, await this.localCommit(root, params.sha));
    agentLog("repositories.commit", { conversation: params.id, ok: files !== undefined, files: files?.files.length ?? 0 });
    if (!files) throw new RPCError(PI_FAILURE, "git diff-tree failed");
    return files;
  }

  private async localCommit(root: string, sha: string): Promise<string> {
    const commit = (await repositoryStatus(root))?.commits.find((candidate) => candidate.sha === sha);
    if (!commit) throw new RPCError(-32602, "commit is not a local commit listed in repositories.status");
    return commit.sha;
  }

  private async switchRepositoryBranch(params: AgentRepositorySwitchRequest) {
    const root = resolve(expandHome(params.root));
    if (!(await this.usedRepository(params.id, root))) throw new RPCError(-32602, "repositories.switch only changes repositories this conversation ran git in");
    if (this.switchingRepositories.has(root)) throw new RPCError(-32602, "Wait for the agent to finish switching branches");
    this.switchingRepositories.add(root);
    const checkBusy = () => {
      for (const chat of this.conversations.values()) {
        if ((chat.id === params.id || this.usesRepository(chat, root)) && (this.runState(chat) === "running" || this.delivering.has(chat.id))) {
          throw new RPCError(-32602, "Wait for the agent to finish before switching branches");
        }
      }
    };
    try {
      checkBusy();
      if (!(await repositoryStatus(root))?.branches.includes(params.branch)) throw new RPCError(-32602, "repositories.switch branch is not a local branch");
      checkBusy();
      const failure = await switchBranch(root, params.branch);
      agentLog("repositories.switch", { conversation: params.id, ok: failure === undefined });
      if (failure) throw new RPCError(-32602, failure);
      const conversation = this.conversations.get(params.id);
      if (conversation) await this.refreshRepositories(conversation);
      return await this.repositoryStatus(params);
    } finally { this.switchingRepositories.delete(root); }
  }

  private usesRepository(conversation: Conversation, root: string) {
    if (conversation.repositories.has(root) || withinRepository(root, conversation.cwd)) return true;
    for (const command of conversation.gitCommands.values()) {
      for (const directory of gitDirectories(command, conversation.cwd)) {
        if (withinRepository(root, directory)) return true;
        try { if (withinRepository(root, realpathSync(directory))) return true; } catch {}
      }
    }
    return false;
  }

  private async usedRepository(id: string, root: string): Promise<boolean> {
    if (await repositoryRoot(root) !== root) return false;
    if (this.conversations.get(id)?.repositories.has(root)) return true;
    const session = await this.sessions.find(id);
    if (!session) throw new RPCError(UNKNOWN_CONVERSATION, `Conversation ${id} has no saved history`);
    for (const command of bashCommands(await readFile(session.path, "utf8"))) {
      for (const directory of gitDirectories(command, session.cwd)) {
        if (await repositoryRoot(directory) === root) return true;
      }
    }
    return false;
  }

  private settle(conversation: Conversation, pi: PiProcess): void {
    conversation.profileTurnHost = undefined;
    this.setRun(conversation, pi, "idle");
    conversation.steers.reset();
    this.returnSteers(conversation, pi);
  }

  private queued(conversation: Conversation, pi: PiProcess, steering: number): void {
    conversation.steering = steering;
    if (this.runState(conversation) === "idle") this.returnSteers(conversation, pi);
  }

  private runningPi(id: string): PiProcess | undefined {
    const process = this.conversations.get(id)?.process;
    return process?.kind === "live" && process.run === "running" ? process.pi : undefined;
  }

  private returnSteers(conversation: Conversation, pi: PiProcess): void {
    if (conversation.steering === 0) return;
    agentLog("steer.returned", { conversation: conversation.id, count: conversation.steering });
    conversation.steering = 0;
    pi.command("clear_queue").catch((error) => agentLog("steer.clearFailed", { conversation: conversation.id, error: String(error) }));
  }

  private setRun(conversation: Conversation, pi: PiProcess, run: RunState): void {
    const process = conversation.process;
    if (process.kind !== "live" || process.pi !== pi || process.run === run) return;
    process.run = run;
    this.notify(conversation, "conversations.changed", { id: conversation.id, state: run, title: conversation.title });
    if (run === "running") conversation.reply = "";
    else this.pushUnwatched(conversation, "completed", conversation.reply || "Finished");
    this.scheduleIdleClose(conversation);
  }

  private retitle(conversation: Conversation, title: string | null): void {
    if (conversation.title === title) return;
    conversation.title = title;
    this.notify(conversation, "conversations.changed", { id: conversation.id, state: this.runState(conversation), title });
  }

  private extensionRequest(conversation: Conversation, record: PiRecord): void {
    const method = String(record.method);
    if (!DIALOG_METHODS.has(method) || typeof record.id !== "string") {
      agentLog("pi.ui", { conversation: conversation.id, method });
      return;
    }
    const promptId = record.id;
    const toolCallId = conversation.activeTools.size === 1 ? [...conversation.activeTools][0] : undefined;
    const timeout = typeof record.timeout === "number" ? record.timeout : undefined;
    const prompt = {
      id: conversation.id,
      promptId,
      method,
      title: typeof record.title === "string" ? record.title : "",
      message: optionalString(record.message),
      options: Array.isArray(record.options) ? record.options.map(String) : undefined,
      placeholder: optionalString(record.placeholder),
      prefill: optionalString(record.prefill),
      toolCallId,
      timeout,
    } as AgentPromptNotification;
    conversation.prompts.set(promptId, prompt);
    if (timeout) setTimeout(() => conversation.prompts.delete(promptId), timeout);
    agentLog("pi.prompt", { conversation: conversation.id, method, toolCall: toolCallId !== undefined });
    const pinned = conversation.profileTurnHost;
    if (!pinned) this.notify(conversation, "conversations.prompt", prompt);
    else if (conversation.subscribers.has(pinned.socket)) this.sendText(pinned.socket, JSON.stringify({ jsonrpc: "2.0", method: "conversations.prompt", params: prompt }));
    this.pushUnwatched(conversation, "needsAttention", optionalString(record.title) || optionalString(record.message) || "Waiting for your answer");
  }

  private pushUnwatched(conversation: Conversation, kind: PushKind, body: string): void {
    if (conversation.subscribers.size > 0) return;
    this.push.send({ kind, conversation: conversation.id, title: conversation.title ?? "Ox", body });
  }
}

function assistantLinks(sessionText: string, cwd: string): Set<string> {
  const paths = new Set<string>();
  for (const line of sessionText.split("\n")) {
    if (!line.includes('"assistant"')) continue;
    let entry: { type?: unknown; message?: unknown };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type !== "message") continue;
    const text = assistantText({ type: "message_end", message: entry.message });
    if (!text) continue;
    marked.walkTokens(Lexer.lex(text, { gfm: true }), token => {
      if (token.type !== "link" && token.type !== "image") return;
      const link = decodeLink((token as Tokens.Link | Tokens.Image).href);
      if (!link.trim() || /[:\x00-\x1f\x7f]/.test(link)) return;
      const expanded = expandHome(link);
      paths.add(isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded));
    });
  }
  return paths;
}

function decodeLink(link: string): string {
  try { return decodeURIComponent(link); } catch { return link; }
}

function sameSummary(a: { branch: string | null; ahead: number; behind: number; changes: number }, b: typeof a): boolean {
  return a.branch === b.branch && a.ahead === b.ahead && a.behind === b.behind && a.changes === b.changes;
}

function bashCommands(sessionText: string): string[] {
  const commands: string[] = [];
  for (const line of sessionText.split("\n")) {
    if (!line.includes('"toolCall"') || !line.includes("git")) continue;
    let entry: { message?: { content?: unknown } };
    try { entry = JSON.parse(line); } catch { continue; }
    const content = Array.isArray(entry.message?.content) ? entry.message.content : [];
    for (const block of content as { type?: unknown; name?: unknown; arguments?: { command?: unknown } }[]) {
      if (block.type === "toolCall" && block.name === "bash" && typeof block.arguments?.command === "string") commands.push(block.arguments.command);
    }
  }
  return commands;
}

function assistantText(record: PiRecord): string | undefined {
  const message = record.message as { role?: unknown; content?: unknown } | undefined;
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  const text = message.content
    .flatMap((block: { type?: unknown; text?: unknown }) => block.type === "text" && typeof block.text === "string" ? [block.text] : [])
    .join("\n\n")
    .trim();
  return text || undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function withinRepository(root: string, path: string) {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

function modelRef(model: { provider?: unknown; id?: unknown } | undefined): AgentModelRef | null {
  return model && typeof model.provider === "string" && typeof model.id === "string" ? { provider: model.provider, id: model.id } : null;
}

function withSnapshotNames(models: AgentModel[]): AgentModel[] {
  const aliases = new Set(models.map((model) => `${model.provider}/${model.id}`));
  return models.map((model) => {
    const name = model.name.replace(/ \(latest\)$/, "");
    const snapshot = /^(.+)-(\d{4})(\d{2})(\d{2})$/.exec(model.id);
    return snapshot && aliases.has(`${model.provider}/${snapshot[1]}`)
      ? { ...model, name: `${name} (${snapshot[2]}-${snapshot[3]}-${snapshot[4]})` }
      : { ...model, name };
  });
}

function toAgentModel(model: Record<string, unknown>): AgentModel {
  return {
    provider: String(model.provider),
    id: String(model.id),
    name: typeof model.name === "string" ? model.name : String(model.id),
    reasoning: model.reasoning === true,
    contextWindow: Number.isInteger(model.contextWindow) ? model.contextWindow as number : undefined,
    maxTokens: Number.isInteger(model.maxTokens) ? model.maxTokens as number : undefined,
    thinkingLevels: supportedThinkingLevels(model),
  };
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function supportedThinkingLevels(model: Record<string, unknown>): string[] {
  if (model.reasoning !== true) return ["off"];
  const map = model.thinkingLevelMap && typeof model.thinkingLevelMap === "object" ? model.thinkingLevelMap as Record<string, unknown> : {};
  return THINKING_LEVELS.filter((level) => map[level] !== null && (level === "xhigh" || level === "max" ? map[level] !== undefined : true));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function canonical<T>(value: T): T {
  if (Array.isArray(value)) return value.map(canonical) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, child]) => [key, canonical(child)])) as T;
}
