import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { Log, errorText } from "../../../Diagnostics/Logging";
import { LogPrivacy } from "../../../Diagnostics/LogPrivacy";
import type { AgentModelReference } from "./RemoteAgentBinding";

type RemoteAgentErrorKind = "remote" | "disconnected" | "timedOut" | "invalidResponse";

export class RemoteAgentError extends Error {
  static readonly missingRepositoryCode = -32003;

  private constructor(readonly kind: RemoteAgentErrorKind, message: string, readonly code?: number) { super(message); }

  static remote(message: string, code?: number) { return new RemoteAgentError("remote", message, code); }
  static disconnected(reason: string) { return new RemoteAgentError("disconnected", `The agent disconnected: ${reason}`); }
  static timedOut(method: string) { return new RemoteAgentError("timedOut", `The agent did not answer ${method} in time`); }
  static invalidResponse(method: string) { return new RemoteAgentError("invalidResponse", `The agent returned an invalid ${method} response`); }

  get isMissingRepository() { return this.kind === "remote" && this.code === RemoteAgentError.missingRepositoryCode; }
}

export type RemoteAgentSelection = { model?: AgentModelReference; thinking?: string };

export const sameSelection = (a: RemoteAgentSelection | undefined, b: RemoteAgentSelection | undefined) =>
  a?.model?.provider === b?.model?.provider && a?.model?.id === b?.model?.id && a?.thinking === b?.thinking;

export type RemoteAgentInbound =
  | { kind: "event"; event: unknown; seq?: number }
  | { kind: "prompt"; params: Record<string, unknown> }
  | { kind: "changed"; params: Record<string, unknown> }
  | { kind: "disconnected"; reason: string };

export class RemoteAgentInboundStream implements AsyncIterable<RemoteAgentInbound> {
  private queue: RemoteAgentInbound[] = [];
  private waiter?: (result: IteratorResult<RemoteAgentInbound>) => void;
  private ended = false;

  constructor(private readonly release: () => void) {}

  push(value: RemoteAgentInbound) {
    if (this.ended) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve({ value, done: false });
    } else this.queue.push(value);
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.release();
    this.waiter?.({ value: undefined, done: true });
    this.waiter = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<RemoteAgentInbound> {
    return {
      next: () => {
        const value = this.queue.shift();
        if (value) return Promise.resolve({ value, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => { this.waiter = resolve; });
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

type ToolHandler = (params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
type Link =
  | { kind: "idle" }
  | { kind: "connecting"; socket: WebSocket; startedAt: number }
  | { kind: "waiting"; retry: ReturnType<typeof setTimeout> }
  | { kind: "open"; socket: WebSocket; heardAt: number; answerBy?: number };
type Suspicion = { kind: "none" } | { kind: "raised"; at: number } | { kind: "mistaken" };
type Request = { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

const quiet = 2000;
const answerWindowMs = 3000;
const urgentRetryCeiling = 2000;
const stopRetryCeiling = 30000;
const maximumMessage = 64 * 1024 * 1024;
const fields = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export class RemoteAgentClient {
  static readonly retryInterval = 2000;
  static readonly connectTimeout = 20000;
  static readonly checkTimeout = 2000;
  static readonly serverIdleTimeout = 30000;

  private link: Link = { kind: "idle" };
  private failures = 0;
  private suspicion: Suspicion = { kind: "none" };
  private roundTrip?: number;
  private pingSentAt?: number;
  private watchdog?: ReturnType<typeof setTimeout>;
  private nextRequestID = 0;
  private pending = new Map<number, Request>();
  private waiters = new Set<() => void>();
  private listeners = new Map<string, Set<RemoteAgentInboundStream>>();
  private toolHandlers = new Map<string, ToolHandler>();
  private toolTasks = new Map<string, Map<string, AbortController>>();
  private opened = new Map<string, number>();
  private applied = new Map<string, RemoteAgentSelection>();
  private pendingStops = new Set<string>();
  private closed = false;
  keepAlive: () => boolean = () => false;
  onConnect?: () => void;
  onDisconnect?: (reason: string) => void;

  constructor(readonly endpoint: string) {}

  get isConnected() { return this.link.kind === "open"; }

  get isClosed() { return this.closed; }

  private get isUrgent() { return this.waiters.size > 0 || [...this.listeners.values()].some(streams => streams.size > 0); }

  private get isAwaited() { return this.isUrgent || this.pending.size > 0; }

  private get isLenient() { return this.suspicion.kind === "mistaken"; }

  private get answerWindow() { return this.isLenient ? RemoteAgentClient.serverIdleTimeout : answerWindowMs; }

  private get retryDelay() {
    if (this.failures === 0) return 0;
    const ceiling = this.isUrgent ? urgentRetryCeiling : stopRetryCeiling;
    return Math.min(250 * 2 ** Math.min(this.failures - 1, 7), ceiling) * (0.8 + Math.random() * 0.4);
  }

  private get deadline() {
    switch (this.link.kind) {
      case "connecting": return this.link.startedAt + RemoteAgentClient.connectTimeout;
      case "open":
        if (this.link.answerBy !== undefined) return this.link.answerBy;
        return this.isAwaited ? this.link.heardAt + quiet : undefined;
      default: return undefined;
    }
  }

  private get socket() { return this.link.kind === "connecting" || this.link.kind === "open" ? this.link.socket : undefined; }

  kick(reason: string) {
    if (this.closed) return;
    const now = performance.now();
    switch (this.link.kind) {
      case "idle":
        if (!this.keepAlive()) return;
        this.connectedSocket();
        break;
      case "waiting":
        this.connectedSocket();
        break;
      case "connecting":
        break;
      case "open": {
        const deadline = now + (this.isLenient ? this.answerWindow : RemoteAgentClient.checkTimeout);
        this.link = { ...this.link, answerBy: Math.min(this.link.answerBy ?? deadline, deadline) };
        this.ping(this.link.socket);
        this.arm();
        break;
      }
    }
    Log.agent.info(`RemoteAgent.kick endpoint=${this.endpoint} reason=${reason}`);
  }

  drop(reason: string) {
    const socket = this.socket;
    if (socket) this.disconnect(socket, reason);
  }

  waitUntilOpen(signal?: AbortSignal) {
    if (this.isConnected || this.closed) return Promise.resolve();
    return new Promise<void>(resolve => {
      const finish = () => { this.waiters.delete(finish); signal?.removeEventListener("abort", finish); resolve(); };
      this.waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
      if (signal?.aborted) return finish();
      if (this.link.kind === "idle") this.connectedSocket();
    });
  }

  async call(method: string, params: unknown = {}, timeout = 120000): Promise<unknown> {
    const socket = this.connectedSocket();
    const id = ++this.nextRequestID;
    const startedAt = performance.now();
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => { if (this.fail(id, RemoteAgentError.timedOut(method))) this.kick("timeout"); }, timeout);
        this.pending.set(id, { method, resolve, reject, timer });
        this.arm();
        this.send(socket, JSON.stringify({ jsonrpc: "2.0", id, method, params })).catch(error => {
          const reason = errorText(error);
          this.disconnect(socket, reason);
          this.fail(id, RemoteAgentError.disconnected(reason));
        });
      });
    } finally {
      Log.agent.info(`RemoteAgent.call endpoint=${this.endpoint} method=${method} durationMs=${Math.round(performance.now() - startedAt)}`);
    }
  }

  inbound(conversationID: string) {
    const streams = this.listeners.get(conversationID) ?? new Set();
    this.listeners.set(conversationID, streams);
    const stream = new RemoteAgentInboundStream(() => {
      streams.delete(stream);
      if (!streams.size && this.listeners.get(conversationID) === streams) this.listeners.delete(conversationID);
    });
    streams.add(stream);
    this.arm();
    return stream;
  }

  setToolHandler(handler: ToolHandler | undefined, conversationID: string) {
    if (handler) { this.toolHandlers.set(conversationID, handler); return; }
    this.toolHandlers.delete(conversationID);
    const tasks = this.toolTasks.get(conversationID);
    if (!tasks) return;
    this.toolTasks.delete(conversationID);
    Log.agent.info(`RemoteAgent.tools cancel conversation=${conversationID} count=${tasks.size}`);
    for (const task of tasks.values()) task.abort();
  }

  async stop(conversationID: string) {
    this.pendingStops.add(conversationID);
    await this.deliverStop(conversationID);
  }

  async deliverStop(conversationID: string) {
    if (!this.pendingStops.has(conversationID)) return;
    try {
      await this.call("conversations.stop", { id: conversationID }, 15000);
      this.pendingStops.delete(conversationID);
      Log.agent.info(`RemoteAgent.stop delivered endpoint=${this.endpoint} conversation=${conversationID}`);
    } catch (error) {
      if (error instanceof RemoteAgentError && error.kind === "remote") {
        this.pendingStops.delete(conversationID);
        Log.agent.warning(`RemoteAgent.stop refused endpoint=${this.endpoint} conversation=${conversationID} error=${errorText(error)}`);
        return;
      }
      Log.agent.warning(`RemoteAgent.stop pending endpoint=${this.endpoint} conversation=${conversationID} error=${errorText(error)}`);
    }
  }

  isOpen(conversationID: string) { return this.opened.has(conversationID); }

  latestSeq(conversationID: string) { return this.opened.get(conversationID); }

  runningToolCalls(conversationID: string) { return [...this.toolTasks.get(conversationID)?.keys() ?? []]; }

  appliedSelection(conversationID: string) { return this.applied.get(conversationID); }

  markApplied(selection: RemoteAgentSelection | undefined, conversationID: string) {
    if (selection) this.applied.set(conversationID, selection);
    else this.applied.delete(conversationID);
  }

  markOpen(conversationID: string, seq: number) { this.opened.set(conversationID, Math.max(this.opened.get(conversationID) ?? 0, seq)); }

  close() {
    this.closed = true;
    this.pendingStops.clear();
    for (const streams of [...this.listeners.values()]) for (const stream of [...streams]) stream.end();
    for (const resume of [...this.waiters]) resume();
    this.drop("The agent was removed");
    if (this.link.kind === "waiting") clearTimeout(this.link.retry);
    this.link = { kind: "idle" };
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }

  private send(socket: WebSocket, text: string) {
    return new Promise<void>((resolve, reject) => {
      const transmit = () => socket.send(text, error => error ? reject(error) : resolve());
      if (socket.readyState === WebSocket.OPEN) return transmit();
      if (socket.readyState !== WebSocket.CONNECTING) return reject(new Error("The connection is closed"));
      const failed = () => reject(new Error("The connection closed before it opened"));
      socket.once("open", () => { socket.off("close", failed); transmit(); });
      socket.once("close", failed);
    });
  }

  private connectedSocket(): WebSocket {
    if (this.closed) throw RemoteAgentError.disconnected("The agent was removed");
    const current = this.socket;
    if (current) return current;
    if (this.link.kind === "waiting") clearTimeout(this.link.retry);
    const socket = new WebSocket(this.endpoint, { maxPayload: maximumMessage, perMessageDeflate: false });
    this.link = { kind: "connecting", socket, startedAt: performance.now() };
    socket.on("open", () => this.open(socket));
    socket.on("pong", () => this.ponged(socket));
    socket.on("close", code => this.disconnect(socket, `The agent closed the connection (code ${code})`));
    socket.on("error", error => this.disconnect(socket, errorText(error)));
    socket.on("message", data => this.receive(socket, data));
    Log.agent.info(`RemoteAgent.connect endpoint=${this.endpoint} failures=${this.failures}`);
    this.arm();
    return socket;
  }

  private scheduleRetry() {
    if (this.link.kind === "waiting") clearTimeout(this.link.retry);
    if (this.closed || !this.isUrgent && this.pendingStops.size === 0) {
      this.link = { kind: "idle" };
      Log.agent.info(`RemoteAgent.rest endpoint=${this.endpoint}`);
      return;
    }
    const delay = this.retryDelay;
    Log.agent.info(`RemoteAgent.retry endpoint=${this.endpoint} failures=${this.failures} delayMs=${Math.round(delay)}`);
    const retry = setTimeout(() => {
      if (this.link.kind === "waiting" && this.link.retry === retry) this.connectedSocket();
    }, delay);
    this.link = { kind: "waiting", retry };
  }

  private open(socket: WebSocket) {
    if (this.link.kind !== "connecting" || this.link.socket !== socket) return;
    this.link = { kind: "open", socket, heardAt: performance.now() };
    if (this.suspicion.kind === "raised") this.suspicion = performance.now() - this.suspicion.at < RemoteAgentClient.checkTimeout ? { kind: "mistaken" } : { kind: "none" };
    Log.agent.info(`RemoteAgent.open endpoint=${this.endpoint} lenient=${this.isLenient}`);
    this.arm();
    const waiting = [...this.waiters];
    this.waiters.clear();
    for (const resume of waiting) resume();
    this.onConnect?.();
    for (const conversationID of this.pendingStops) void this.deliverStop(conversationID);
  }

  private heard(socket: WebSocket) {
    if (this.link.kind === "connecting" && this.link.socket === socket) this.open(socket);
    if (this.link.kind !== "open" || this.link.socket !== socket) return;
    this.link = { kind: "open", socket, heardAt: performance.now() };
  }

  private arm() {
    clearTimeout(this.watchdog);
    const deadline = this.deadline;
    if (deadline === undefined) {
      this.watchdog = undefined;
      return;
    }
    this.watchdog = setTimeout(() => this.expire(), Math.max(0, deadline - performance.now()));
  }

  private expire() {
    const now = performance.now();
    const link = this.link;
    if (link.kind === "connecting" && now - link.startedAt >= RemoteAgentClient.connectTimeout) {
      this.disconnect(link.socket, "The agent didn't answer the connection");
    } else if (link.kind === "open" && link.answerBy !== undefined && now >= link.answerBy) {
      this.suspicion = { kind: "raised", at: now };
      this.disconnect(link.socket, "The agent stopped answering");
    } else if (link.kind === "open" && link.answerBy === undefined && this.isAwaited && now - link.heardAt >= quiet) {
      this.link = { ...link, answerBy: now + this.answerWindow };
      this.ping(link.socket);
    }
    this.arm();
  }

  private ping(socket: WebSocket) {
    this.pingSentAt = performance.now();
    socket.ping(undefined, undefined, error => { if (error) this.disconnect(socket, errorText(error)); });
  }

  private ponged(socket: WebSocket) {
    const sentAt = this.pingSentAt;
    if (sentAt !== undefined) {
      const elapsed = performance.now() - sentAt;
      this.roundTrip = elapsed;
      if (this.isLenient && elapsed < answerWindowMs) {
        this.suspicion = { kind: "none" };
        Log.agent.info(`RemoteAgent.strict endpoint=${this.endpoint} rttMs=${Math.round(elapsed)}`);
      }
    }
    this.heard(socket);
    this.arm();
  }

  private receive(socket: WebSocket, data: WebSocket.RawData) {
    this.heard(socket);
    try {
      const value = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]).toString("utf8"));
      this.handle(value, socket);
    } catch (error) {
      this.disconnect(socket, errorText(error));
    }
  }

  private handle(value: unknown, socket: WebSocket) {
    const message = fields(value);
    if (!message) return;
    if (this.socket === socket) this.failures = 0;
    if (typeof message.method === "string") {
      const params = message.params ?? null;
      if (message.id !== undefined && message.id !== null) void this.answer(message.id as string | number, message.method, params, socket);
      else this.route(message.method, params);
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = this.settle(message.id);
    if (!entry) return;
    const error = fields(message.error);
    if (error) entry.reject(RemoteAgentError.remote(typeof error.message === "string" ? error.message : `${entry.method} failed`, typeof error.code === "number" ? error.code : undefined));
    else entry.resolve(message.result ?? null);
  }

  private route(method: string, params: unknown) {
    const body = fields(params);
    const conversationID = typeof body?.id === "string" ? body.id : undefined;
    if (!body || !conversationID) return;
    let inbound: RemoteAgentInbound;
    switch (method) {
      case "conversations.event": {
        const seq = typeof body.seq === "number" ? body.seq : undefined;
        const latest = this.opened.get(conversationID);
        if (seq !== undefined && latest !== undefined) this.opened.set(conversationID, Math.max(latest, seq));
        inbound = { kind: "event", event: body.event ?? null, seq };
        break;
      }
      case "conversations.prompt":
        inbound = { kind: "prompt", params: body };
        break;
      case "conversations.changed":
        if (body.state === "exited") {
          this.opened.delete(conversationID);
          this.applied.delete(conversationID);
        }
        inbound = { kind: "changed", params: body };
        break;
      default:
        return;
    }
    for (const stream of this.listeners.get(conversationID) ?? []) stream.push(inbound);
  }

  private async answer(id: string | number, method: string, params: unknown, socket: WebSocket) {
    const body = fields(params);
    const conversationID = typeof body?.id === "string" ? body.id : undefined;
    const handler = conversationID ? this.toolHandlers.get(conversationID) : undefined;
    let response: object;
    if (method === "tools.call" && conversationID && handler && body) {
      const result = await this.runTool(handler, body, conversationID, typeof id === "string" ? id : randomUUID());
      response = { jsonrpc: "2.0", id, result };
    } else {
      Log.agent.warning(`RemoteAgent.request rejected method=${method}`);
      response = { jsonrpc: "2.0", id, error: { code: -32601, message: "Ox conversation is not running" } };
    }
    if (this.socket !== socket) {
      Log.agent.warning(`RemoteAgent.request reply dropped method=${method} reason=disconnected`);
      return;
    }
    try { await this.send(socket, JSON.stringify(response)); }
    catch (error) { Log.agent.error(`RemoteAgent.request reply failed method=${method} error=${errorText(error)}`); }
  }

  private async runTool(handler: ToolHandler, params: Record<string, unknown>, conversationID: string, callID: string) {
    const controller = new AbortController();
    const tasks = this.toolTasks.get(conversationID) ?? new Map<string, AbortController>();
    this.toolTasks.set(conversationID, tasks);
    tasks.set(callID, controller);
    try { return await handler(params, controller.signal); }
    finally {
      tasks.delete(callID);
      if (!tasks.size && this.toolTasks.get(conversationID) === tasks) this.toolTasks.delete(conversationID);
    }
  }

  private settle(id: number) {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    return entry;
  }

  private fail(id: number, error: Error) {
    const entry = this.settle(id);
    entry?.reject(error);
    return !!entry;
  }

  private disconnect(socket: WebSocket, reason: string) {
    if (this.socket !== socket) return;
    const quietMs = this.link.kind === "open" ? performance.now() - this.link.heardAt : undefined;
    const opened = this.link.kind === "open";
    socket.removeAllListeners("message");
    socket.on("error", () => {});
    socket.terminate();
    this.opened.clear();
    this.applied.clear();
    for (const tasks of this.toolTasks.values()) for (const task of tasks.values()) task.abort();
    Log.agent.warning(`RemoteAgent.disconnect endpoint=${this.endpoint} reason=${LogPrivacy.text(reason, 200)} opened=${opened} quietMs=${quietMs === undefined ? -1 : Math.round(quietMs)} rttMs=${this.roundTrip === undefined ? -1 : Math.round(this.roundTrip)} urgent=${this.isUrgent} lenient=${this.isLenient}`);
    this.roundTrip = undefined;
    this.pingSentAt = undefined;
    this.link = { kind: "idle" };
    this.scheduleRetry();
    this.arm();
    this.failures++;
    const failed = [...this.pending.values()];
    this.pending.clear();
    for (const entry of failed) {
      clearTimeout(entry.timer);
      entry.reject(RemoteAgentError.disconnected(reason));
    }
    this.onDisconnect?.(reason);
    for (const streams of this.listeners.values()) for (const stream of streams) stream.push({ kind: "disconnected", reason });
  }
}
