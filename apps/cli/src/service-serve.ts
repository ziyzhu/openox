import { timingSafeEqual } from "node:crypto";
import { HeadlessError, HeadlessHost, log, type HeadlessErrorCode } from "./service-headless.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_BODY_BYTES = 1_000_000;

const STATUS: Record<HeadlessErrorCode, number> = {
  INVALID_INPUT: 400, UNKNOWN_SERVICE: 404, UNKNOWN_ACTION: 404, AUTH_REQUIRED: 403, APPROVAL_REQUIRED: 403,
  BUSY: 429, DRAINING: 503, TIMEOUT: 504, ACTION_FAILED: 502, INVALID_OUTPUT: 502,
};

export type HTTPOptions = { host: HeadlessHost; hostname: string; port: number; token?: string; timeoutMs: number };

const json = (status: number, body: unknown, requestId: string) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-request-id": requestId } });

const failure = (status: number, code: string, message: string, requestId: string) => json(status, { error: { code, message } }, requestId);

function authorized(request: Request, token: string | undefined): boolean {
  if (!token) return true;
  const presented = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function body(request: Request): Promise<unknown> {
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new HeadlessError("INVALID_INPUT", `request body exceeds ${MAX_BODY_BYTES} bytes`);
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch (error) { throw new HeadlessError("INVALID_INPUT", `invalid JSON: ${(error as Error).message}`); }
}

async function route(request: Request, options: HTTPOptions, requestId: string): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname === "/health") return json(200, options.host.status(), requestId);
  if (request.method === "GET" && pathname === "/ready") return json(options.host.ready ? 200 : 503, options.host.status(), requestId);
  if (request.method === "GET" && pathname === "/services") {
    return json(200, { services: options.host.services().map(service => ({ id: service.id, manifest: service.manifest })) }, requestId);
  }
  if (request.method === "POST" && pathname === "/reload") {
    await options.host.reload();
    return json(200, options.host.status(), requestId);
  }
  const action = pathname.match(/^\/services\/([^/]+)\/actions\/([^/]+)$/);
  if (request.method === "POST" && action) {
    const value = await options.host.invoke({ domain: decodeURIComponent(action[1]!), action: decodeURIComponent(action[2]!),
      args: await body(request), approved: false, timeoutMs: options.timeoutMs, requestId });
    return json(200, { value }, requestId);
  }
  return failure(404, "NOT_FOUND", `${request.method} ${pathname} is not a route`, requestId);
}

export function serveHTTP(options: HTTPOptions) {
  if (!LOOPBACK_HOSTS.has(options.hostname) && !options.token) throw new Error("--token is required to listen beyond loopback");
  const server = Bun.serve({
    hostname: options.hostname,
    port: options.port,
    async fetch(request) {
      const requestId = request.headers.get("x-request-id")?.slice(0, 100) || crypto.randomUUID();
      const started = Date.now();
      const { pathname } = new URL(request.url);
      let response: Response;
      if (!authorized(request, options.token)) response = failure(401, "UNAUTHORIZED", "missing or invalid bearer token", requestId);
      else {
        try { response = await route(request, options, requestId); }
        catch (error) {
          response = error instanceof HeadlessError
            ? failure(STATUS[error.code], error.code, error.message, requestId)
            : failure(500, "INTERNAL", (error as Error).message, requestId);
        }
      }
      log("http", { requestId, method: request.method, path: pathname, status: response.status, durationMs: Date.now() - started });
      return response;
    },
  });
  log("listen", { url: `http://${server.hostname}:${server.port}`, auth: options.token ? "bearer" : "none" });
  return server;
}
