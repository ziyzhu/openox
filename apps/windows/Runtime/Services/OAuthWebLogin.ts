import { createServer } from "node:http";

const active = new Set<number>();

export async function receiveOAuthCallback(callback: URL, state: string, signal: AbortSignal, ready: (signal: AbortSignal) => Promise<URL | void>) {
  signal.throwIfAborted();
  const port = Number(callback.port);
  if (active.has(port)) throw new Error("Finish the current browser sign-in before starting another.");
  active.add(port);
  const complete = new AbortController();
  const wait = AbortSignal.any([signal, complete.signal, AbortSignal.timeout(180_000)]);
  let server: ReturnType<typeof createServer> | undefined;
  const matches = (target: URL) => target.origin === callback.origin && target.pathname === callback.pathname &&
    target.searchParams.get("state") === state && (target.searchParams.has("code") || target.searchParams.has("error"));
  try {
    return await new Promise<URL>((resolve, reject) => {
      const listener = createServer((request, response) => {
        const target = URL.parse(request.url ?? "/", callback);
        const valid = target && request.method === "GET" && request.headers.host === callback.host && matches(target);
        response.writeHead(valid ? 200 : 400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
        response.end(valid ? "Authorization received. You can return to Ox." : "Authorization could not be completed.", () => { if (valid) resolve(target); });
      });
      server = listener;
      listener.on("error", reject);
      wait.addEventListener("abort", () => reject(wait.reason), { once: true });
      if (wait.aborted) { reject(wait.reason); return; }
      listener.listen(port, callback.hostname, () => {
        void ready(wait).then(target => {
          if (target && matches(target)) resolve(target);
          else if (target) reject(new Error("The pasted authorization callback is invalid or expired."));
        }, reject);
      });
    });
  } finally {
    complete.abort();
    if (server) {
      const closing = new Promise<void>(resolve => server!.close(() => resolve()));
      server.closeAllConnections();
      await closing;
    }
    active.delete(port);
  }
}
