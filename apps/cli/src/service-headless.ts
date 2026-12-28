import vm from "node:vm";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { parseHTML } from "linkedom";
import Schema from "typebox/schema";
import runtimeSource from "../../shared/Runtime/Services/Web/ServiceActionRuntime.js" with { type: "text" };
import { inspectInstaller } from "@openox/protocol/installer";
import { validateServiceManifest, type JSONSchema, type ServiceManifest } from "@openox/protocol/manifest";
import { withRepository } from "./repositories.ts";
import packageMetadata from "../package.json";

export type HeadlessErrorCode = "INVALID_INPUT" | "UNKNOWN_SERVICE" | "UNKNOWN_ACTION" | "AUTH_REQUIRED" | "APPROVAL_REQUIRED"
  | "BUSY" | "DRAINING" | "TIMEOUT" | "ACTION_FAILED" | "INVALID_OUTPUT";

export class HeadlessError extends Error {
  readonly code: HeadlessErrorCode;
  constructor(code: HeadlessErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type HeadlessService = { id: string; manifest: ServiceManifest };

export type HeadlessInvocation = { domain: string; action: string; args: unknown; approved: boolean; timeoutMs: number; requestId?: string };

type ServiceRuntime = {
  callServiceAction: (name: string, args: unknown) => Promise<unknown>;
  status: () => { state: string; error: string | null; actionCount: number };
};

type Instance = {
  runtime: ServiceRuntime;
  context: vm.Context;
  controller: AbortController;
  timers: Set<ReturnType<typeof setTimeout>>;
  invocations: number;
  fetches: number;
  active: number;
  retired: boolean;
};

type Slot = { service: HeadlessService; source: string; instance: Instance | undefined; active: number };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

type Cookie = { name: string; value: string; domain: string; hostOnly: boolean };

class CookieJar {
  private cookies: Cookie[] = [];

  header(host: string): string {
    return this.cookies.filter(cookie => cookie.hostOnly ? cookie.domain === host : host === cookie.domain || host.endsWith(`.${cookie.domain}`))
      .map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
  }

  store(host: string, response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";").map(part => part.trim());
      const separator = pair.indexOf("=");
      if (separator <= 0) continue;
      const name = pair.slice(0, separator);
      const fields = new Map(attributes.map(attribute => {
        const index = attribute.indexOf("=");
        return index < 0 ? [attribute.toLowerCase(), ""] : [attribute.slice(0, index).toLowerCase(), attribute.slice(index + 1)];
      }));
      const declared = fields.get("domain")?.replace(/^\./, "").toLowerCase();
      if (declared && host !== declared && !host.endsWith(`.${declared}`)) continue;
      const domain = declared || host;
      this.cookies = this.cookies.filter(cookie => !(cookie.name === name && cookie.domain === domain));
      const expires = fields.has("max-age") ? Number(fields.get("max-age")) <= 0 : fields.has("expires") && Date.parse(fields.get("expires")!) <= Date.now();
      if (!expires) this.cookies.push({ name, value: pair.slice(separator + 1), domain, hostOnly: !declared });
    }
  }
}

const invocationCookies = new AsyncLocalStorage<CookieJar>();
const RECYCLE_AFTER = 100;
export const DEFAULT_USER_AGENT = `ox/${packageMetadata.version}`;
const MAX_ACTIVE_PER_SERVICE = 4;

export const log = (event: string, fields: Record<string, string | number | undefined>) =>
  process.stderr.write(`[headless] ${event} ${Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`).join(" ")}\n`);

const message = (error: unknown) => String((error as Error)?.message ?? error);

const actionFailure = (action: string, reason: string) => /\b(document|localStorage|sessionStorage|navigator) is not defined/.test(reason)
  ? `${action} needs a browser page; run it in a Profile instead`
  : reason;

function schemaErrors(schema: JSONSchema, definitions: ServiceManifest["$defs"], value: unknown): string[] {
  const validator = Schema.Compile({ ...schema, ...(definitions ? { $defs: definitions } : {}) } as never);
  if (validator.Check(value)) return [];
  const [, errors] = validator.Errors(value);
  return errors.slice(0, 5).map(error => `${error.instancePath || "/"} ${error.message}`);
}

function frozenLocation(baseUrl: string) {
  const url = new URL(baseUrl);
  return Object.freeze({
    href: url.href, origin: url.origin, protocol: url.protocol, host: url.host, hostname: url.hostname,
    port: url.port, pathname: url.pathname, search: url.search, hash: url.hash, toString: () => url.href,
  });
}

class HeadlessDOMParser {
  parseFromString(markup: string) {
    return parseHTML(/<html[\s>]/i.test(markup) ? markup : `<!doctype html><html><head></head><body>${markup}</body></html>`).document;
  }
}

function guardedFetch(domain: string, baseUrl: string, userAgent: string, instance: () => Instance): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), baseUrl);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
      throw new TypeError(`headless fetch requires HTTPS: ${url.host}`);
    }
    const current = instance();
    current.fetches += 1;
    const started = Date.now();
    const { credentials, signal, ...rest } = init;
    const method = rest.method ?? (input instanceof Request ? input.method : "GET");
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(rest.headers).forEach((value, name) => headers.set(name, value));
    if (!headers.has("user-agent")) headers.set("user-agent", userAgent);
    const jar = credentials === "omit" ? undefined : invocationCookies.getStore();
    const cookie = jar?.header(url.hostname);
    if (cookie && !headers.has("cookie")) headers.set("cookie", cookie);
    try {
      const response = await fetch(input instanceof Request ? input : url,
        { ...rest, headers, signal: AbortSignal.any(signal ? [current.controller.signal, signal] : [current.controller.signal]) });
      jar?.store(url.hostname, response);
      log("fetch", { service: domain, host: url.host, method, status: response.status, durationMs: Date.now() - started });
      return response;
    } catch (error) {
      log("fetch", { service: domain, host: url.host, method, status: "failed", durationMs: Date.now() - started });
      throw error;
    }
  }) as typeof fetch;
}

function createInstance(manifest: ServiceManifest, source: string, userAgent: string): Instance {
  const instance = { controller: new AbortController(), timers: new Set(), invocations: 0, fetches: 0, active: 0, retired: false } as unknown as Instance;
  const track = (handle: ReturnType<typeof setTimeout>) => (instance.timers.add(handle), handle);
  const consoleLog = (level: string) => (...values: unknown[]) =>
    log("console", { service: manifest.domain, level, message: JSON.stringify(values.map(value => typeof value === "string" ? value : message(value)).join(" ")) });
  instance.context = vm.createContext({
    location: frozenLocation(manifest.baseUrl),
    fetch: guardedFetch(manifest.domain, manifest.baseUrl, userAgent, () => instance),
    console: { log: consoleLog("log"), info: consoleLog("info"), warn: consoleLog("warn"), error: consoleLog("error"), debug: consoleLog("debug") },
    webkit: { messageHandlers: { oxConsole: { postMessage: (entry: { level?: string; msg?: string }) => consoleLog(entry?.level ?? "log")(entry?.msg ?? "") } } },
    setTimeout: (handler: () => void, delay?: number) => track(setTimeout(handler, delay)),
    setInterval: (handler: () => void, delay?: number) => track(setInterval(handler, delay)),
    clearTimeout, clearInterval, queueMicrotask, structuredClone, atob, btoa, crypto,
    URL, URLSearchParams, AbortController, AbortSignal, Headers, Request, Response, FormData, Blob,
    TextEncoder, TextDecoder, DOMParser: HeadlessDOMParser,
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, postMessage: () => {},
  });
  vm.runInContext("globalThis.window = globalThis; globalThis.self = globalThis;", instance.context);
  vm.runInContext(runtimeSource, instance.context, { filename: "ServiceActionRuntime.js" });
  instance.runtime = vm.runInContext(`window.ox = window.__openOxCreateServiceRuntime(${JSON.stringify(manifest.domain)})`, instance.context) as ServiceRuntime;
  vm.runInContext(source, instance.context, { filename: `${manifest.domain}/actions.js`, timeout: 5000 });
  const status = instance.runtime.status();
  if (status.state !== "ready") throw new Error(`service installer did not complete: ${status.error ?? status.state}`);
  return instance;
}

function retire(slot: Slot, instance: Instance) {
  instance.retired = true;
  if (slot.instance === instance) slot.instance = undefined;
  if (instance.active > 0) return;
  instance.controller.abort();
  for (const timer of instance.timers) clearTimeout(timer);
}

async function loadServices(root: string, ids: string[]): Promise<Map<string, Slot>> {
  const slots = new Map<string, Slot>();
  for (const id of ids.filter(service => service.startsWith("web:"))) {
    const directory = join(root, "web", id.slice(4));
    const validated = validateServiceManifest(JSON.parse(await readFile(join(directory, "service.json"), "utf8")), "repository");
    if (!validated.ok) throw new Error(`${id}: invalid service.json: ${validated.errors.join("; ")}`);
    const source = await readFile(join(directory, "actions.js"), "utf8");
    const problems = inspectInstaller(source, validated.manifest);
    if (problems.length) throw new Error(`${id}: ${problems.join("; ")}`);
    slots.set(validated.manifest.domain, { service: { id, manifest: validated.manifest }, source, instance: undefined, active: 0 });
  }
  return slots;
}

export type HostPhase = "serving" | "draining";

export class HeadlessHost {
  readonly origin: string;
  private slots: Map<string, Slot>;
  private loadedAt: Date;
  private phase: HostPhase = "serving";
  private active = 0;
  private idle: (() => void) | undefined;

  private readonly userAgent: string;

  private constructor(origin: string, slots: Map<string, Slot>, loadedAt: Date, userAgent: string) {
    this.origin = origin;
    this.slots = slots;
    this.loadedAt = loadedAt;
    this.userAgent = userAgent;
  }

  static async load(origin: string, userAgent = DEFAULT_USER_AGENT): Promise<HeadlessHost> {
    const slots = await withRepository(origin, (root, repository) => loadServices(root, repository.services));
    log("load", { repository: origin, services: slots.size, userAgent: JSON.stringify(userAgent) });
    return new HeadlessHost(origin, slots, new Date(), userAgent);
  }

  async reload(): Promise<void> {
    const slots = await withRepository(this.origin, (root, repository) => loadServices(root, repository.services));
    const previous = this.slots;
    this.slots = slots;
    this.loadedAt = new Date();
    for (const slot of previous.values()) if (slot.instance) retire(slot, slot.instance);
    log("reload", { repository: this.origin, services: slots.size });
  }

  status() {
    return { phase: this.phase, active: this.active, repository: this.origin, loadedAt: this.loadedAt.toISOString(),
      services: [...this.slots.values()].map(slot => slot.service.id) };
  }

  get ready(): boolean {
    return this.phase === "serving";
  }

  async drain(timeoutMs: number): Promise<void> {
    this.phase = "draining";
    const started = Date.now();
    log("drain", { status: "started", active: this.active });
    if (this.active > 0) {
      await Promise.race([
        new Promise<void>(resolve => { this.idle = resolve; }),
        new Promise<void>(resolve => setTimeout(resolve, timeoutMs).unref()),
      ]);
    }
    log("drain", { status: this.active ? "timed_out" : "completed", active: this.active, durationMs: Date.now() - started });
  }

  services(): HeadlessService[] {
    return [...this.slots.values()].map(slot => slot.service);
  }

  async invoke(request: HeadlessInvocation): Promise<unknown> {
    if (this.phase === "draining") throw new HeadlessError("DRAINING", "server is shutting down; retry on another instance");
    this.active += 1;
    try { return await this.run(request); }
    finally {
      this.active -= 1;
      if (this.active === 0) this.idle?.();
    }
  }

  private async run(request: HeadlessInvocation): Promise<unknown> {
    const slot = this.slots.get(request.domain.replace(/^web:/, ""));
    if (!slot) throw new HeadlessError("UNKNOWN_SERVICE", `repository has no web service ${request.domain}`);
    const { manifest, id } = slot.service;
    const action = manifest.actions.find(candidate => candidate.id === request.action);
    if (!action) throw new HeadlessError("UNKNOWN_ACTION", `unknown action: ${id}:${request.action}`);
    if (action.requireAuth) throw new HeadlessError("AUTH_REQUIRED", `${request.action} requires a signed-in session; run it in a Profile instead`);
    if (action.requireApproval && !request.approved) throw new HeadlessError("APPROVAL_REQUIRED", `${request.action} requires approval`);
    const inputErrors = schemaErrors(action.inputSchema, manifest.$defs, request.args);
    if (inputErrors.length) throw new HeadlessError("INVALID_INPUT", `invalid input: ${inputErrors.join("; ")}`);
    if (slot.active >= MAX_ACTIVE_PER_SERVICE) throw new HeadlessError("BUSY", `${id} already runs ${slot.active} actions`);

    slot.active += 1;
    const started = Date.now();
    let instance: Instance | undefined;
    let fetchesBefore = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let outcome: "succeeded" | "failed" | "timeout" = "failed";
    try {
      instance = slot.instance ??= createInstance(manifest, slot.source, this.userAgent);
      instance.invocations += 1;
      instance.active += 1;
      fetchesBefore = instance.fetches;
      const args = vm.runInContext("JSON.parse", instance.context)(JSON.stringify(request.args ?? {}));
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new HeadlessError("TIMEOUT", `timed out after ${request.timeoutMs}ms`)), request.timeoutMs);
      });
      const call = instance.runtime;
      const result = await Promise.race([invocationCookies.run(new CookieJar(), () => call.callServiceAction(request.action, args)), timeout])
        .catch(error => { throw error instanceof HeadlessError ? error : new HeadlessError("ACTION_FAILED", actionFailure(request.action, message(error))); });
      const value = JSON.parse(JSON.stringify(result ?? null));
      const outputErrors = schemaErrors(action.outputSchema, manifest.$defs, value);
      if (outputErrors.length) throw new HeadlessError("INVALID_OUTPUT", `invalid output: ${outputErrors.join("; ")}`);
      outcome = "succeeded";
      return value;
    } catch (error) {
      if (error instanceof HeadlessError && error.code === "TIMEOUT") outcome = "timeout";
      throw error instanceof HeadlessError ? error : new HeadlessError("ACTION_FAILED", message(error));
    } finally {
      clearTimeout(deadline);
      slot.active -= 1;
      if (instance) instance.active -= 1;
      const recycle = !!instance && (instance.retired || outcome === "timeout" || instance.invocations >= RECYCLE_AFTER);
      if (instance && recycle) retire(slot, instance);
      log("invoke", { requestId: request.requestId, service: manifest.domain, action: request.action, status: outcome,
        fetches: instance ? instance.fetches - fetchesBefore : 0, durationMs: Date.now() - started, recycled: recycle ? 1 : undefined });
    }
  }
}

export async function invokeHeadless(repository: string, request: HeadlessInvocation, userAgent?: string): Promise<Record<string, unknown>> {
  const host = await HeadlessHost.load(repository, userAgent);
  return { value: await host.invoke(request) };
}
