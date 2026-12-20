import { AGENT_DEFAULT_PORT } from "@openox/protocol/agent";

export type AgentNotificationHandler = (method: string, params: Record<string, unknown>) => void;
export type AgentRequestHandler = (method: string, params: Record<string, unknown>, id: unknown) => Promise<unknown>;

export function agentEndpoint(value = process.env.OX_AGENT_ENDPOINT ?? `ws://127.0.0.1:${AGENT_DEFAULT_PORT}`): string {
  const url = new URL(value);
  if (!["ws:", "wss:"].includes(url.protocol)) throw new Error("Agent endpoint must be a ws:// or wss:// URL");
  const authority = value.trim().slice(value.trim().indexOf("://") + 3).split(/[/?#]/, 1)[0];
  if (url.protocol === "ws:" && !url.port && !/:\d+$/.test(authority ?? "")) url.port = String(AGENT_DEFAULT_PORT);
  return url.toString();
}

export class AgentRPCError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class AgentClient {
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private sequence = 0;
  onNotification: AgentNotificationHandler = () => {};
  onRequest: AgentRequestHandler = async (method) => { throw new AgentRPCError(-32601, `Method not found: ${method}`); };
  onClose: () => void = () => {};

  private readonly socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = (event) => this.receive(String(event.data));
    socket.onclose = () => {
      for (const pending of this.pending.values()) pending.reject(new Error("Agent connection closed before response"));
      this.pending.clear();
      this.onClose();
    };
  }

  static connect(endpoint: string, signal?: AbortSignal): Promise<AgentClient> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(agentEndpoint(endpoint));
      const cleanup = () => {
        signal?.removeEventListener("abort", abort);
        socket.onopen = null;
        socket.onerror = null;
        socket.onclose = null;
      };
      const abort = () => {
        cleanup();
        socket.close();
        reject(signal?.reason);
      };
      const failed = () => {
        cleanup();
        reject(new Error(`Could not connect to ${endpoint}; start ox agent serve and check the endpoint`));
      };
      socket.onopen = () => { cleanup(); resolve(new AgentClient(socket)); };
      socket.onerror = failed;
      socket.onclose = failed;
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  get connected() { return this.socket.readyState === WebSocket.OPEN; }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<T> {
    if (!this.connected) return Promise.reject(new Error("Agent connection closed before request"));
    const id = `client-${++this.sequence}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try { this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params })); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  close(): void { this.socket.close(); }

  rejectRequest(id: string, message: string) {
    if (!this.connected) throw new Error("Agent connection closed before the tool response.");
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
  }

  private receive(raw: string): void {
    let message: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      message = value as Record<string, unknown>;
    } catch { return; }
    if (typeof message.method === "string" && message.id !== undefined) void this.answer(message.id, message.method, message.params as Record<string, unknown>);
    else if (typeof message.method === "string") this.onNotification(message.method, message.params as Record<string, unknown>);
    else {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));
      const error = message.error as { code: number; message: string } | undefined;
      if (error) pending.reject(new AgentRPCError(error.code, error.message));
      else pending.resolve(message.result);
    }
  }

  private async answer(id: unknown, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      const result = await this.onRequest(method, params, id);
      if (this.connected) this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      const code = error instanceof AgentRPCError ? error.code : -32000;
      if (this.connected) this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: (error as Error).message } }));
    }
  }
}
