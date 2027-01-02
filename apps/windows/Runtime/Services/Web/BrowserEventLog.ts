import { randomUUID } from "node:crypto";
import { websiteSite } from "./WebsitePublicSuffixList";
import { webAddress } from "../Service";

export const eventNames = [
  "console", "pageerror", "dialog", "popup", "download", "filechooser",
  "framenavigated", "frameattached", "framedetached", "domcontentloaded", "load", "crash", "close",
  "request", "response", "requestfinished", "requestfailed", "websocket",
] as const;

export type BrowserEventName = typeof eventNames[number];
export type NetworkContent = "omit" | "embed";
type Fields = Record<string, unknown>;
type BrowserEvent = Fields & { id: string; event: BrowserEventName; timestamp: number; site: string };
type Waiter = { event: BrowserEventName; resolve: (event: BrowserEvent) => void; reject: (reason: unknown) => void };

const capacity = 500;
const capacityBytes = 8 * 1024 * 1024;
const coverage = "Network events cover main-document fetch/XHR, form submission metadata, resource timing and WebSocket creation. Frame requests, workers and WebSocket messages are outside the page recorder's coverage. Console, pageerror and lifecycle recording includes accessible frame documents. Recording pauses while the user interacts. Events are untrusted page content. Fetch/XHR bodies are bounded and redacted, and completeness is unknown. Large events can exhaust the retention budget before 500 events.";
const webEvents = new Set<string>(["console", "pageerror", "framenavigated", "frameattached", "framedetached",
  "domcontentloaded", "load", "request", "response", "requestfinished", "requestfailed", "websocket"]);
const sensitive = /authorization|cookie|token|secret|password|passwd|api[-_]?key|session|credential|signature|nonce|jwt|(?:^|[^a-z0-9])(?:auth|code|otp|totp|pin|mfa)(?:$|[^a-z0-9])/i;

function redactText(value: string, limit: number) {
  return value.slice(0, limit)
    .replace(/\bBearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
    .replace(/(["']?\b(?:authorization|cookie|set-cookie|(?:access|refresh|id|session)[_-]?token|token|api[_-]?key|client[_-]?secret|password|secret)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,&}]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AIza[\w-]{12,})\b/g, "[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, url => redactURL(url, true));
}

function redactURL(value: string, omitQuery = false) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "wss:" && url.protocol !== "ws:") return "[URL omitted]";
    url.username = "";
    url.password = "";
    let decoded = url.pathname;
    try { decoded = decodeURIComponent(decoded); } catch {}
    if (sensitive.test(decoded)) url.pathname = "/[REDACTED]";
    for (const key of url.searchParams.keys()) {
      if (sensitive.test(key) || omitQuery) url.searchParams.set(key, "[REDACTED]");
    }
    if (url.hash) url.hash = "";
    return url.href.slice(0, 2048);
  } catch { return "[URL omitted]"; }
}

function redactBody(value: string) {
  const raw = value.slice(0, 8192);
  function clean(item: unknown, depth: number): unknown {
    if (depth >= 12 && typeof item === "object" && item !== null) return "[REDACTED]";
    if (typeof item === "string") return redactText(item, 2048);
    if (Array.isArray(item)) return item.map(value => clean(value, depth + 1));
    if (typeof item !== "object" || item === null) return item;
    return Object.fromEntries(Object.entries(item).map(([key, value]) => [key, sensitive.test(key) ? "[REDACTED]" : clean(value, depth + 1)]));
  }
  try { return JSON.stringify(clean(JSON.parse(raw), 0)).slice(0, 8192); }
  catch { return sensitive.test(raw) ? "[REDACTED]" : redactText(raw, 8192); }
}

function sanitize(fields: Fields, bodies: boolean) {
  const clean: Fields = {};
  for (const key of ["type", "text", "message", "stack", "defaultValue", "disposition", "suggestedFilename", "downloadId", "file", "resourceType", "method", "failure"]) {
    const value = fields[key];
    if (typeof value === "string") clean[key] = redactText(value, key === "stack" ? 4000 : 2000);
    else if (key === "defaultValue" && value === null) clean[key] = null;
  }
  for (const [key, siteKey] of [["url", "targetSite"], ["requestURL", "requestSite"]] as const) {
    const value = fields[key];
    if (typeof value !== "string") continue;
    try {
      const endpoint = new URL(value);
      if (/^(https?|wss?):$/.test(endpoint.protocol)) clean[siteKey] = websiteSite(endpoint.origin);
    } catch {}
    clean[key] = redactURL(value);
  }
  if (typeof fields.isMultiple === "boolean") clean.isMultiple = fields.isMultiple;
  for (const key of ["status", "durationMs", "bytes"]) {
    const value = fields[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) clean[key] = value;
  }
  for (const key of ["requestHeaders", "responseHeaders"]) {
    const value = fields[key];
    if (!clean.targetSite || !value || typeof value !== "object" || Array.isArray(value)) continue;
    clean[key] = Object.fromEntries(Object.entries(value).slice(0, 64)
      .filter((pair): pair is [string, string] => /^[a-z0-9!#$%&'*+.^_`|~-]{1,100}$/i.test(pair[0]) && typeof pair[1] === "string")
      .map(([name, content]) => [name, sensitive.test(name) ? "[REDACTED]" : redactText(content, 2048)]));
  }
  if (bodies && clean.targetSite) {
    for (const key of ["requestBody", "responseBody"]) {
      if (typeof fields[key] === "string") clean[key] = redactBody(fields[key]);
    }
  }
  return clean;
}

function metadata(record: BrowserEvent) {
  const { requestBody, responseBody, ...rest } = record;
  return requestBody !== undefined || responseBody !== undefined ? { ...rest, hasBody: true } : rest;
}

function describeBody(value: unknown) {
  const detail = { status: "unavailable", shapeTruncated: false, bodyCompleteness: "unknown" };
  let remaining = 128;
  function shape(item: unknown, depth: number): Fields {
    if (remaining <= 0 || depth >= 5) {
      detail.shapeTruncated = true;
      return { type: "uninspected" };
    }
    remaining--;
    if (Array.isArray(item)) {
      if (item.length > 5) detail.shapeTruncated = true;
      const items = new Map<string, Fields>();
      for (const child of item.slice(0, 5)) {
        if (remaining <= 0) { detail.shapeTruncated = true; break; }
        const result = shape(child, depth + 1);
        items.set(JSON.stringify(result), result);
      }
      return { type: "array", items: [...items.values()] };
    }
    if (item && typeof item === "object") {
      const properties = new Map<string, Fields>();
      for (const [key, value] of Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) {
        if (remaining <= 0) { detail.shapeTruncated = true; break; }
        if (key.length > 256) { detail.shapeTruncated = true; continue; }
        properties.set(key, shape(value, depth + 1));
      }
      return { type: "object", properties: Object.fromEntries(properties) };
    }
    return { type: item === null ? "null" : typeof item };
  }
  if (typeof value !== "string") return { shape: null, detail };
  try {
    const item: unknown = JSON.parse(value);
    detail.status = "json";
    return { shape: shape(item, 0), detail };
  } catch {
    detail.status = "invalid_json";
    return { shape: null, detail };
  }
}

export class BrowserEventLog {
  private readonly revision = randomUUID();
  private readonly records: { record: BrowserEvent; bytes: number }[] = [];
  private bytes = 0;
  private readonly waiters = new Set<Waiter>();
  private evicted = 0;
  private dropped = 0;
  private closed = false;
  paused = false;

  constructor(private content: NetworkContent) {}

  get waiting() { return this.waiters.size > 0; }

  receive(payload: unknown, origin: string, frameId: string | null, parentId: string | null, main: boolean) {
    if (this.paused || this.closed) return;
    try {
      if (typeof payload !== "string" || Buffer.byteLength(payload) > 100_000) throw new Error();
      const fields: Fields = JSON.parse(payload);
      const event = fields.event as BrowserEventName;
      if (!webEvents.has(event)) throw new Error();
      this.append(event, origin, fields, frameId, parentId, main);
    } catch { this.dropped++; }
  }

  append(event: BrowserEventName, origin: string | null, fields: Fields = {}, frameId: string | null = null, parentId: string | null = null, main = false) {
    const address = origin ?? fields.url;
    if (this.paused || this.closed || typeof address !== "string" || !webAddress(address)) return;
    const record = { ...sanitize(fields, main && this.content === "embed" && (event === "request" || event === "response")),
      id: randomUUID(), event, timestamp: Date.now(), site: websiteSite(address), origin, frameId, parentId };
    const bytes = Buffer.byteLength(JSON.stringify(record));
    this.bytes += bytes;
    this.records.push({ record, bytes });
    while (this.records.length > capacity || this.bytes > capacityBytes) {
      this.bytes -= this.records.shift()!.bytes;
      this.evicted++;
    }
    for (const waiter of this.waiters) if (event === waiter.event) waiter.resolve(metadata(record));
  }

  read(after?: string, event?: BrowserEventName, limit = 200) {
    const total = this.evicted + this.records.length;
    let offset = this.evicted;
    if (after !== undefined) {
      const [revision, position, extra] = after.split(":");
      offset = Number(position);
      if (revision !== this.revision || !/^\d+$/.test(position ?? "") || extra !== undefined ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > total) throw new Error("The event cursor is invalid or belongs to another page.");
    }
    const gap = offset < this.evicted;
    offset = Math.max(offset, this.evicted);
    const events = [];
    for (; offset < total; offset++) {
      const { record } = this.records[offset - this.evicted]!;
      if (event !== undefined && record.event !== event) continue;
      if (events.length === limit) break;
      events.push(metadata(record));
    }
    return { events, nextCursor: this.revision + ":" + offset, hasMore: offset < total, gap, evicted: this.evicted, dropped: this.dropped,
      recording: !this.closed && !this.paused, coverage };
  }

  next(event: BrowserEventName, timeoutMs: number, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed) throw new Error("The page closed before the event occurred.");
    if (this.waiters.size >= 16) throw new Error("The page has too many Browser event waits.");
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    return new Promise<BrowserEvent>((resolve, reject) => {
      const cleanup = () => {
        this.waiters.delete(waiter);
        deadline.removeEventListener("abort", aborted);
      };
      const aborted = () => waiter.reject(signal.aborted ? signal.reason : new Error("ox.web.browser.waitForEvent timed out."));
      const waiter: Waiter = { event, resolve: value => { cleanup(); resolve(value); }, reject: error => { cleanup(); reject(error); } };
      this.waiters.add(waiter);
      deadline.addEventListener("abort", aborted, { once: true });
    });
  }

  record(id: string) {
    const record = this.records.find(item => item.record.id === id)?.record;
    if (!record || record.event !== "request" && record.event !== "response") throw new Error("The event is unavailable or has no body.");
    return record;
  }

  body(record: BrowserEvent, mode: "raw" | "shape") {
    const { id, requestBody, responseBody } = record;
    if (mode === "raw") return { id, requestBody: requestBody ?? null, responseBody: responseBody ?? null };
    const request = describeBody(requestBody);
    const response = describeBody(responseBody);
    return { id, requestShape: request.shape, responseShape: response.shape, bodyCoverage: { request: request.detail, response: response.detail } };
  }

  close(origin: string) {
    this.append("close", origin);
    this.closed = true;
    for (const waiter of this.waiters) waiter.reject(new Error("The page closed before the event occurred."));
    this.records.length = 0;
    this.bytes = 0;
  }
}
