import { lookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { brotliDecompress, createBrotliDecompress, createGunzip, createInflate, gunzip, inflate } from "node:zlib";
import { basename, extname, join } from "node:path";
import { Worker } from "node:worker_threads";

const privateAddresses = new BlockList();
for (const [network, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) privateAddresses.addSubnet(network, bits, "ipv4");
const publicIPv6 = new BlockList();
publicIPv6.addSubnet("2000::", 3, "ipv6");
for (const [network, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) privateAddresses.addSubnet(network, bits, "ipv6");
const tailscaleAddresses = new BlockList();
tailscaleAddresses.addSubnet("100.64.0.0", 10, "ipv4");
tailscaleAddresses.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

function publicAddress(address: string) {
  const family = isIP(address);
  return family === 4 ? !privateAddresses.check(address, "ipv4") : family === 6 && publicIPv6.check(address, "ipv6") && !privateAddresses.check(address, "ipv6");
}

export type PublicURLPolicy = { httpsOnly?: boolean; allowTailscale?: boolean; anyPort?: boolean };

function allowedAddress(address: string, url: URL, policy?: PublicURLPolicy) {
  if (policy?.allowTailscale && url.protocol === "https:" && url.hostname.endsWith(".ts.net")) {
    return tailscaleAddresses.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
  }
  return publicAddress(address);
}

export function allowsResolvedAddresses(url: URL, addresses: readonly string[]) {
  return addresses.length > 0 && (addresses.every(publicAddress) || addresses.every(address => allowedAddress(address, url, { allowTailscale: true })));
}

export function publicURL(url: URL, { httpsOnly, anyPort }: PublicURLPolicy = {}) {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const ordinaryPort = anyPort || !url.port || !httpsOnly && (url.port === "80" || url.port === "443");
  const publicHost = isIP(host) ? publicAddress(host) : host.includes(".") && ![".local", ".localhost", ".internal"].some(suffix => host.endsWith(suffix));
  if (url.username || url.password || !publicHost || !ordinaryPort ||
    url.protocol !== "https:" && (httpsOnly || url.protocol !== "http:")) {
    throw new Error(httpsOnly ? "Use a public HTTPS URL." : "Use a public HTTP or HTTPS URL.");
  }
  return url;
}

export async function resolvePublicURL(url: URL, policy?: PublicURLPolicy) {
  publicURL(url, policy);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!isIP(host)) {
    const addresses = await promisify(lookup)(host, { all: true });
    if (!addresses.length || addresses.some(({ address }) => !allowedAddress(address, url, policy))) throw new Error("The host did not resolve to an allowed address.");
  }
  return url;
}

export async function resolvePublicHostAddress(host: string) {
  const url = publicURL(new URL("https://" + host), { httpsOnly: true });
  const addresses = await promisify(lookup)(url.hostname, { all: true });
  if (!addresses.length || addresses.some(({ address }) => !allowedAddress(address, url))) {
    throw new Error("The host did not resolve to an allowed address.");
  }
  return addresses[0]!.address;
}

const decoders = new Map([["gzip", promisify(gunzip)], ["deflate", promisify(inflate)], ["br", promisify(brotliDecompress)]]);

type PublicRequest = PublicURLPolicy & { method?: string; headers?: Record<string, string>; body?: Buffer; signal: AbortSignal };

function openPublic(url: URL, options: PublicRequest) {
  publicURL(url, options);
  const network = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = network(url, { method: options.method ?? "GET", headers: { "Accept-Encoding": "identity", "User-Agent": publicUserAgent, ...options.headers }, signal: options.signal, agent: false,
      lookup(host, lookupOptions, done) {
        lookup(host, { ...lookupOptions, all: true }, (error, addresses) => {
          if (error || !addresses.length || addresses.some(({ address }) => !allowedAddress(address, url, options))) {
            done(error ?? new Error("The host did not resolve to an allowed address."), "", 0);
          } else if (lookupOptions.all) done(null, addresses);
          else done(null, addresses[0]!.address, addresses[0]!.family);
        });
      },
    }, resolve);
    request.once("error", reject);
    request.end(options.body);
  });
}

function responseMetadata(response: IncomingMessage) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) for (const item of [value].flat()) if (item !== undefined) headers.append(name, item);
  return { status: response.statusCode ?? 502, statusText: response.statusMessage ?? "", headers };
}

function redirectLocation(status: number, headers: Headers) {
  return [301, 302, 303, 307, 308].includes(status) ? headers.get("location") : null;
}

export const publicUserAgent = "OpenOx/1 (Windows; +https://github.com/ziyzhu/openox)";

export async function requestPublic(url: URL, options: PublicRequest & { maximumBytes: number }) {
  const response = await openPublic(url, options);
  const metadata = responseMetadata(response);
  const { status, headers } = metadata;
  try {
    if (redirectLocation(status, headers)) return { ...metadata, body: Buffer.alloc(0) };
    if (Number(headers.get("content-length")) > options.maximumBytes) throw new Error("The web response exceeded its size limit.");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > options.maximumBytes) throw new Error("The web response exceeded its size limit.");
      chunks.push(chunk);
    }
    let body = Buffer.concat(chunks, size);
    const encoding = headers.get("content-encoding")?.toLowerCase();
    if (body.length && encoding && encoding !== "identity") {
      const decode = decoders.get(encoding);
      if (!decode) throw new Error("The web response uses an unsupported compression format.");
      body = await decode(body, { maxOutputLength: options.maximumBytes });
    }
    return { ...metadata, body };
  } finally { response.destroy(); }
}

export async function streamPublic(url: URL, options: PublicRequest) {
  const response = await openPublic(url, options);
  const metadata = responseMetadata(response);
  if (options.method === "HEAD" || [204, 205, 304].includes(metadata.status) || redirectLocation(metadata.status, metadata.headers)) {
    response.destroy();
    return new Response(null, metadata);
  }
  const encoding = metadata.headers.get("content-encoding")?.toLowerCase();
  const decompress = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : undefined;
  const decoded = decompress ? response.pipe(decompress) : response;
  if (decompress) {
    response.once("error", error => decompress.destroy(error));
    decompress.once("close", () => response.destroy());
  }
  const body = Readable.toWeb(decoded) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, metadata);
}

export type WebFetchInput = { purpose: string; url: string; options?: { maxBytes?: number; maxPages?: number } };
type WebKind = "image" | "pdf" | "text" | "html" | "file";
export type WebExtractionInput = { body: Uint8Array; kind: WebKind; url: string; options: WebFetchInput["options"] };
export type WebExtractionResult = { kind: WebKind | "feed"; text: string | null; truncated: boolean; unsupported: string | null;
  feed?: { entries: Record<string, string>[] } & Record<string, string | Record<string, string>[]> };
const maxBytes = 10 * 1024 * 1024;
const maxExecutionBytes = 2 * maxBytes;
const mimeExtensions: Record<string, string> = { "text/html": ".html", "application/xhtml+xml": ".html", "text/plain": ".txt",
  "text/csv": ".csv", "text/markdown": ".md", "text/xml": ".xml", "application/xml": ".xml", "application/json": ".json",
  "application/javascript": ".js", "application/atom+xml": ".atom", "application/rss+xml": ".rss", "application/pdf": ".pdf",
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg", "application/zip": ".zip" };

function fileKind(mime: string): WebKind {
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("text/") || /^application\/(?:json|xml|javascript)$/.test(mime) || /\+(?:json|xml)$/.test(mime)) return "text";
  return "file";
}

function filename(url: URL, mime: string) {
  const path = basename(url.pathname);
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { decoded = path; }
  const safe = decoded.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 120);
  const extension = mimeExtensions[mime] ?? ".bin";
  if (!/[a-zA-Z0-9]/.test(safe)) return "web-response" + extension;
  const existing = extname(safe).toLowerCase();
  return existing === extension || (extension === ".jpg" && existing === ".jpeg") || (extension === ".html" && existing === ".htm") ? safe : safe + extension;
}

async function extract(input: WebExtractionInput & { pdfDetails?: true }, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(join(__dirname, "web-extraction-worker.cjs"), { workerData: input, resourceLimits: { maxOldGenerationSizeMb: 128 } });
  const stopped = Promise.withResolvers<never>();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([stopped.promise, new Promise<WebExtractionResult & { pages?: number }>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("The web extraction worker stopped.")));
      worker.once("message", ({ value, error }: { value?: WebExtractionResult & { pages?: number }; error?: string }) => {
        if (value) resolve(value);
        else reject(new Error(error ?? "The web extraction worker returned an invalid result."));
      });
      if (signal.aborted) abort();
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
    void worker.terminate();
  }
}

export async function inspectBrowserPDF(body: Uint8Array, url: string, options: { maxBytes: number; maxPages: number }, signal: AbortSignal) {
  if (new TextDecoder().decode(body.subarray(0, 5)) !== "%PDF-") throw new Error("The browser returned an invalid PDF.");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const result = await extract({ body, kind: "pdf", url, pdfDetails: true, options }, deadline);
  if (!result.pages || !Number.isSafeInteger(result.pages) || result.pages < 1) throw new Error("The browser returned an invalid PDF.");
  return { pages: result.pages, text: result.text, truncated: result.truncated };
}

export class WebFetchClient {
  private budgets = new Map<string, { used: number; bytes: number; last: number }>();

  private async request(address: string, invocation: string, signal?: AbortSignal) {
    const now = Date.now();
    for (const [key, budget] of this.budgets) if (now - budget.last > 600_000) this.budgets.delete(key);
    const state = this.budgets.get(invocation) ?? { used: 0, bytes: 0, last: now };
    if (state.used >= 8) throw new Error("One execution may fetch at most eight resources.");
    state.used++;
    state.last = now;
    this.budgets.set(invocation, state);
    const started = publicURL(new URL(address));
    const connect = AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]);
    let url = started;
    let reply;
    for (let redirects = 0; ; redirects++) {
      reply = await requestPublic(url, { maximumBytes: maxBytes, headers: { Accept: "*/*" }, signal: connect });
      const location = redirectLocation(reply.status, reply.headers);
      if (!location) break;
      if (redirects >= 5) throw new Error("The resource exceeded the five-redirect limit.");
      url = publicURL(new URL(location, url));
    }
    state.bytes += reply.body.byteLength;
    if (state.bytes > maxExecutionBytes) throw new Error("Responses exceeded the 20 MiB execution limit.");
    reply.headers.delete("set-cookie");
    reply.headers.delete("set-cookie2");
    const mime = reply.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase().trim() || "application/octet-stream";
    return { reply, url, mime, redirected: url.href !== started.href };
  }

  async attachment(address: string, invocation: string, signal?: AbortSignal) {
    const { reply, url, mime } = await this.request(address, invocation, signal);
    if (reply.status < 200 || reply.status >= 300) throw new Error(`The resource returned HTTP ${reply.status}.`);
    return { data: reply.body, mimeType: mime, displayName: filename(url, mime) };
  }

  async fetch(input: WebFetchInput, invocation: string, signal?: AbortSignal) {
    const { reply, url, mime, redirected } = await this.request(input.url, invocation, signal);
    const kind = fileKind(mime);
    const parse = AbortSignal.any([AbortSignal.timeout(25_000), ...(signal ? [signal] : [])]);
    const result = await extract({ body: reply.body, kind, url: url.href, options: input.options }, parse);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, statusText: reply.statusText, url: url.href,
      redirected, headers: Object.fromEntries(reply.headers), filename: filename(url, mime), bytes: reply.body.byteLength,
      ...result, attached: false as const };
  }
}
