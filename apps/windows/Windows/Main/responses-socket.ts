import { isDeepStrictEqual } from "node:util";
import { Log, errorText } from "../../Diagnostics/Logging";

type Body = Record<string, unknown>;
type Continuation = { request: Body; responseID: string; output: unknown[] };
type Entry = { socket: WebSocket; account: string; created: number; busy: boolean; continuation?: Continuation; expiry?: NodeJS.Timeout };
type Failure = Error & { received: boolean; reused: boolean };

const idleMilliseconds = 75_000;
const maximumAge = 55 * 60_000;
const cooldown = 60_000;
const entries = new Map<string, Entry>();
const fallbacks = new Map<string, number>();

function failure(error: unknown, received: boolean, reused: boolean): Failure {
  return Object.assign(error instanceof Error ? error : new Error(String(error)), { received, reused });
}

function replays(replayed: unknown, original: unknown): boolean {
  if (Array.isArray(replayed) && Array.isArray(original)) return replayed.length === original.length && replayed.every((item, index) => replays(item, original[index]));
  if (replayed && original && typeof replayed === "object" && typeof original === "object" && !Array.isArray(replayed) && !Array.isArray(original)) {
    return Object.entries(replayed).every(([key, value]) => key in original && replays(value, (original as Body)[key]));
  }
  return isDeepStrictEqual(replayed, original);
}

function delta(current: Body, continuation: Continuation) {
  const { input: previousInput, previous_response_id: _previous, ...previous } = continuation.request;
  const { input: currentInput, previous_response_id: _current, ...comparable } = current;
  if (!Array.isArray(previousInput) || !Array.isArray(currentInput) || !isDeepStrictEqual(comparable, previous)) return undefined;
  const baseline = previousInput.length + continuation.output.length;
  if (currentInput.length < baseline) return undefined;
  if (!previousInput.every((item, index) => isDeepStrictEqual(currentInput[index], item))) return undefined;
  if (!continuation.output.every((item, index) => replays(currentInput[previousInput.length + index], item))) return undefined;
  return currentInput.slice(baseline);
}

function message(body: Body, continuation?: Continuation) {
  const input = continuation && delta(body, continuation);
  const { stream: _stream, background: _background, ...rest } = body;
  return { ...rest, ...input ? { input, previous_response_id: continuation!.responseID } : {}, type: "response.create" };
}

function release(session: string, entry: Entry, keep: boolean, continuation?: Continuation) {
  clearTimeout(entry.expiry);
  if (entries.get(session) !== entry) { entry.socket.close(1000, "done"); return; }
  if (!keep || entry.socket.readyState !== WebSocket.OPEN) {
    entry.socket.close(1000, "done");
    entries.delete(session);
    return;
  }
  entry.busy = false;
  entry.continuation = continuation;
  entry.expiry = setTimeout(() => {
    if (entries.get(session) !== entry || entry.busy) return;
    entry.socket.close(1000, "idle_timeout");
    entries.delete(session);
  }, idleMilliseconds);
  entry.expiry.unref();
}

function lease(session: string, account: string, open: () => WebSocket) {
  const entry = entries.get(session);
  if (entry && !entry.busy && entry.account === account && entry.socket.readyState === WebSocket.OPEN && Date.now() - entry.created < maximumAge) {
    clearTimeout(entry.expiry);
    entry.busy = true;
    return { entry, reused: true };
  }
  if (entry && !entry.busy) { clearTimeout(entry.expiry); entry.socket.close(1000, "replaced"); entries.delete(session); }
  const fresh: Entry = { socket: open(), account, created: Date.now(), busy: true };
  if (!entry || !entry.busy) entries.set(session, fresh);
  return { entry: fresh, reused: false };
}

function opened(socket: WebSocket, signal?: AbortSignal) {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = (error?: unknown) => {
      clearTimeout(timer);
      socket.removeEventListener("open", open);
      socket.removeEventListener("error", failed);
      socket.removeEventListener("close", failed);
      signal?.removeEventListener("abort", aborted);
      if (error) reject(error); else resolve();
    };
    const open = () => done();
    const failed = () => done(new Error("The ChatGPT WebSocket connection could not be opened."));
    const aborted = () => { socket.close(1000, "cancelled"); done(signal!.reason); };
    const timer = setTimeout(() => { socket.close(1000, "timeout"); done(new Error("The ChatGPT WebSocket connection timed out.")); }, 15_000);
    socket.addEventListener("open", open);
    socket.addEventListener("error", failed);
    socket.addEventListener("close", failed);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

async function attempt(url: string, headers: Record<string, string>, body: Body, session: string, account: string, signal?: AbortSignal) {
  const target = new URL(url);
  target.protocol = target.protocol === "http:" ? "ws:" : "wss:";
  const { entry, reused } = lease(session, account, () => new WebSocket(target, { headers } as unknown as string[]));
  const outgoing = message(body, entry.continuation);
  const continued = "previous_response_id" in outgoing;
  let received = false;
  try {
    await opened(entry.socket, signal);
    signal?.throwIfAborted();
    const text = JSON.stringify(outgoing);
    Log.network.info(`chatgpt.websocket send connection=${reused ? "reused" : "new"} continuation=${continued ? "delta" : "full"} items=${Array.isArray(outgoing.input) ? outgoing.input.length : 0} bytes=${text.length}`);
    const encoder = new TextEncoder();
    const first = Promise.withResolvers<ReadableStream<Uint8Array>>();
    first.promise.catch(() => {});
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let finished = false;
    const stream = new ReadableStream<Uint8Array>({ start: value => { controller = value; }, cancel: () => finish(false) });
    const timer = setTimeout(() => fail(new Error("ChatGPT did not answer over WebSocket within 15 seconds.")), 15_000);
    const cleanup = () => {
      clearTimeout(timer);
      entry.socket.removeEventListener("message", receive);
      entry.socket.removeEventListener("close", closed);
      entry.socket.removeEventListener("error", closed);
      signal?.removeEventListener("abort", aborted);
    };
    const finish = (keep: boolean, continuation?: Continuation) => {
      if (finished) return;
      finished = true;
      cleanup();
      release(session, entry, keep, continuation);
    };
    const fail = (error: unknown) => {
      if (finished) return;
      finish(false);
      if (received) controller.error(error);
      else first.reject(failure(error, false, reused));
    };
    const receive = (event: MessageEvent) => {
      if (typeof event.data !== "string") { fail(new Error("ChatGPT sent an unsupported WebSocket frame.")); return; }
      const data = event.data;
      let parsed: { type?: string; response?: { id?: string; output?: unknown[] }; error?: { code?: string } };
      try { parsed = JSON.parse(data); } catch { fail(new Error("ChatGPT sent an unreadable WebSocket event.")); return; }
      if (!received && parsed.type === "error") { fail(new Error(`ChatGPT WebSocket error: ${parsed.error?.code ?? "unknown"}`)); return; }
      if (!received) { received = true; clearTimeout(timer); first.resolve(stream); }
      controller.enqueue(encoder.encode(`event: ${parsed.type ?? "message"}\ndata: ${data}\n\n`));
      if (parsed.type === "response.completed") {
        finish(!!parsed.response?.id, parsed.response?.id ? { request: body, responseID: parsed.response.id, output: parsed.response.output ?? [] } : undefined);
        controller.close();
      } else if (parsed.type === "response.failed" || parsed.type === "response.incomplete" || parsed.type === "error") {
        finish(false);
        controller.close();
      }
    };
    const closed = () => fail(new Error("The ChatGPT WebSocket connection closed during the response."));
    const aborted = () => fail(signal!.reason);
    entry.socket.addEventListener("message", receive);
    entry.socket.addEventListener("close", closed);
    entry.socket.addEventListener("error", closed);
    signal?.addEventListener("abort", aborted, { once: true });
    try { entry.socket.send(text); } catch (error) { fail(error); }
    return await first.promise;
  } catch (error) {
    if ((error as Failure).received === undefined) release(session, entry, false);
    throw (error as Failure).received === undefined ? failure(error, received, reused) : error;
  }
}

export function resumeSocket(session: string) {
  fallbacks.delete(session);
}

export async function responsesSocket(url: string, headers: Record<string, string>, body: Body, session: string, account: string, signal?: AbortSignal) {
  if ((fallbacks.get(session) ?? 0) > Date.now()) return undefined;
  for (let retry = 0; ; retry++) {
    try {
      const stream = await attempt(url, headers, body, session, account, signal);
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    } catch (error) {
      signal?.throwIfAborted();
      const { received, reused } = error as Failure;
      if (received) { fallbacks.set(session, Date.now() + cooldown); throw error; }
      if (reused && retry === 0) { Log.network.warning(`chatgpt.websocket reused connection failed; reconnecting error=${errorText(error)}`); continue; }
      fallbacks.set(session, Date.now() + cooldown);
      for (const [key, entry] of entries) if (key === session && !entry.busy) { entry.socket.close(1000, "transport_failure"); entries.delete(key); }
      Log.network.warning(`chatgpt.websocket unavailable; using SSE for ${cooldown / 1000}s error=${errorText(error)}`);
      return undefined;
    }
  }
}
