import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import { AgentSchemas, type AgentContext, type AgentContextLayout, type AgentTool, type AgentToolCallResult } from "@openox/protocol/agent";
import { OX_UNAVAILABLE } from "./agent-pi-extension.ts";
import { agentLog } from "./agent-log.ts";
import type { AgentSocket } from "./agent-serve.ts";

export type BridgeTarget = { id: string; context: AgentContext; tools: AgentTool[]; host: () => AgentSocket | undefined; recordLayout: (layout: AgentContextLayout) => void };
type Outcome = "ok" | "error" | "unavailable" | "cancelled" | "lost";
type Timer = ReturnType<typeof setTimeout>;
type Link =
  | { kind: "waiting"; expires: Timer }
  | { kind: "sent"; socket: AgentSocket }
  | { kind: "detached"; socket: AgentSocket; expires: Timer };
type ToolCall = {
  link: Link;
  request: string;
  host: BridgeTarget["host"];
  conversationId: string;
  toolCallId: string;
  name: string;
  started: number;
  write: (record: Record<string, unknown>) => void;
  close: () => void;
};

const KEEPALIVE_MS = 15000;
const DETACHED_GRACE_MS = 600000;
const WAITING_GRACE_MS = 120000;
const encoder = new TextEncoder();
const unavailable: AgentToolCallResult = { content: [{ type: "text", text: OX_UNAVAILABLE }], isError: true };
const lost: AgentToolCallResult = {
  content: [{ type: "text", text: "Ox lost this tool call while reconnecting. Check whether it took effect before retrying." }],
  isError: true,
};

export class ToolBridge {
  private server?: ReturnType<typeof Bun.serve>;
  private readonly calls = new Map<string, ToolCall>();
  private readonly reports = new Map<string, { socket: AgentSocket; at: number; running: Set<string> }>();
  private readonly resolve: (token: string) => BridgeTarget | undefined;

  constructor(resolve: (token: string) => BridgeTarget | undefined) {
    this.resolve = resolve;
  }

  start(): string {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request, server) => this.handle(request, server.requestIP(request)?.address),
    });
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    for (const id of [...this.calls.keys()]) this.finish(id, unavailable, "unavailable");
    void this.server?.stop(true);
  }

  receiveResponse(socket: AgentSocket, message: Record<string, unknown>): void {
    const id = String(message.id);
    const call = this.calls.get(id);
    if (!call) {
      agentLog("tool.unmatched_response", { connection: socket.data.id });
      return;
    }
    const sender = call.link.kind === "sent" && call.link.socket === socket;
    if (!sender && (call.link.kind === "waiting" || call.host() !== socket)) {
      agentLog("tool.foreign_response", { connection: socket.data.id, conversation: call.conversationId, name: call.name });
      return;
    }
    if (!sender) agentLog("tool.reattached_response", { connection: socket.data.id, conversation: call.conversationId, name: call.name });
    const error = message.error as { message?: unknown } | undefined;
    if (error) this.finish(id, { content: [{ type: "text", text: String(error.message ?? "Tool call failed") }], isError: true }, "error");
    else if (!Value.Check(AgentSchemas, AgentSchemas.AgentToolCallResult, message.result)) {
      this.finish(id, { content: [{ type: "text", text: "Ox returned an invalid tool result" }], isError: true }, "error");
    } else {
      const result = message.result as AgentToolCallResult;
      this.finish(id, result, result.isError ? "error" : "ok");
    }
  }

  receiveProgress(params: { id: string; toolCallId: string; message: string }): void {
    for (const call of this.calls.values()) {
      if (call.conversationId === params.id && call.toolCallId === params.toolCallId) {
        call.write({ type: "progress", message: params.message });
      }
    }
  }

  reconcile(conversationId: string, socket: AgentSocket, running: string[]): void {
    this.reports.set(conversationId, { socket, at: performance.now(), running: new Set(running) });
    for (const [id, call] of this.calls) if (call.link.kind === "detached") this.dropIfLost(id, call, call.link.socket);
  }

  attached(conversationId: string, socket: AgentSocket): void {
    for (const call of this.calls.values()) {
      if (call.conversationId !== conversationId || call.link.kind !== "waiting" || !this.dispatch(call, socket)) continue;
      agentLog("tool.resumed", { connection: socket.data.id, conversation: conversationId, name: call.name, waitedMs: Math.round(performance.now() - call.started) });
    }
  }

  forget(conversationId: string): void {
    this.reports.delete(conversationId);
  }

  socketClosed(socket: AgentSocket): void {
    for (const [id, call] of this.calls) {
      if (call.link.kind !== "sent" || call.link.socket !== socket || this.dropIfLost(id, call, socket)) continue;
      call.link = { kind: "detached", socket, expires: setTimeout(() => this.finish(id, unavailable, "unavailable"), DETACHED_GRACE_MS) };
      agentLog("tool.detached", { connection: socket.data.id, conversation: call.conversationId, name: call.name, graceMs: DETACHED_GRACE_MS });
    }
  }

  private dropIfLost(id: string, call: ToolCall, socket: AgentSocket): boolean {
    const report = this.reports.get(call.conversationId);
    if (!report || report.socket === socket || report.at < call.started || report.running.has(id)) return false;
    agentLog("tool.lost", { connection: socket.data.id, conversation: call.conversationId, name: call.name });
    this.finish(id, lost, "lost");
    return true;
  }

  private dispatch(call: ToolCall, socket: AgentSocket): boolean {
    if (call.link.kind !== "waiting" || socket.readyState !== WebSocket.OPEN || socket.send(call.request) === 0) return false;
    clearTimeout(call.link.expires);
    call.link = { kind: "sent", socket };
    return true;
  }

  private async handle(request: Request, address: string | undefined): Promise<Response> {
    if (!isLoopback(address)) return new Response("Forbidden", { status: 403 });
    const [, token = "", ...route] = new URL(request.url).pathname.split("/");
    const target = this.resolve(token);
    if (!target) return new Response("Forbidden", { status: 403 });
    const path = route.join("/");
    if (request.method === "GET" && path === "context") return Response.json({ sections: target.context.sections, tools: target.tools });
    if (request.method === "POST" && path === "context/layout") {
      const body = await request.json().catch(() => undefined);
      if (!Value.Check(AgentSchemas.AgentContextLayout, body)) return new Response("Invalid context layout", { status: 400 });
      target.recordLayout(body as AgentContextLayout);
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && path === "tools/call") {
      const body = await request.json().catch(() => undefined) as { toolCallId?: unknown; name?: unknown; args?: unknown } | undefined;
      if (typeof body?.toolCallId !== "string" || typeof body.name !== "string") return new Response("Invalid tool call", { status: 400 });
      return this.call(target, body.toolCallId, body.name, body.args ?? {}, request.signal);
    }
    return new Response("Not found", { status: 404 });
  }

  private call(target: BridgeTarget, toolCallId: string, name: string, args: unknown, signal: AbortSignal): Response {
    if (!target.tools.some(tool => tool.name === name)) {
      agentLog("tool.call", { conversation: target.id, name, durationMs: 0, outcome: "unavailable" });
      return new Response(`${JSON.stringify({ type: "result", ...unavailable })}\n`);
    }
    const id = `tool-${randomUUID()}`;
    const started = performance.now();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        value.enqueue(line({ type: "accepted" }));
      },
      cancel: () => this.finish(id, undefined, "cancelled"),
    });
    const write = (record: Record<string, unknown>) => {
      try { controller.enqueue(line(record)); } catch {}
    };
    const keepalive = setInterval(() => write({ type: "keepalive" }), KEEPALIVE_MS);
    const close = () => {
      clearInterval(keepalive);
      try { controller.close(); } catch {}
    };
    const call: ToolCall = {
      link: { kind: "waiting", expires: setTimeout(() => this.finish(id, unavailable, "unavailable"), WAITING_GRACE_MS) },
      request: JSON.stringify({ jsonrpc: "2.0", id, method: "tools.call", params: { id: target.id, toolCallId, name, args } }),
      host: target.host, conversationId: target.id, toolCallId, name, started, write, close,
    };
    this.calls.set(id, call);
    signal.addEventListener("abort", () => this.finish(id, undefined, "cancelled"), { once: true });
    const socket = target.host();
    if (!socket || !this.dispatch(call, socket)) agentLog("tool.waiting", { conversation: target.id, name, graceMs: WAITING_GRACE_MS });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
  }

  private finish(id: string, result: AgentToolCallResult | undefined, outcome: Outcome): void {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    if (call.link.kind !== "sent") clearTimeout(call.link.expires);
    if (result) call.write({ type: "result", ...result });
    call.close();
    agentLog("tool.call", {
      conversation: call.conversationId,
      name: call.name,
      durationMs: Math.round(performance.now() - call.started),
      outcome,
    });
  }
}

function line(record: Record<string, unknown>): Uint8Array {
  return encoder.encode(`${JSON.stringify(record)}\n`);
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
