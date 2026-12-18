import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext, type Context } from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import { DurableDatabase } from "../Runtime/Durable/DurableDatabase";
import { errorText } from "../Diagnostics/Logging";

export type DurableWorkerData = { harness: string; database: string };
export type WorkerInbound =
  | { type: "command"; id: number; entry: string; json: string }
  | { type: "deliver"; id: number; json: string; error: string | null }
  | { type: "stream"; id: number; json: string }
  | { type: "dispose" }
  | { type: "erase" };
export type WorkerOutbound =
  | { type: "complete"; id: number; json: string | null; error: string | null }
  | { type: "native"; id: number; method: string; params: string }
  | { type: "cancel"; id: number }
  | { type: "log"; level: "debug" | "info" | "warning" | "error"; message: string }
  | { type: "fatal"; message: string }
  | { type: "disposed" };

type Harness = { deliver(id: number, json: string, error: string | null): void; streamEvent(id: number, json: string): void };

const port = parentPort!;
const { harness, database: databasePath } = workerData as DurableWorkerData;
const database = new DurableDatabase(databasePath);
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const pending = new Set<number>();
const cancelled = new Set<number>();
let nextTimer = 0;
let fatal: string | undefined;
let context: Context | undefined;

const post = (message: WorkerOutbound) => port.postMessage(message);
const log = (level: "debug" | "info" | "warning" | "error", message: string) => post({ type: "log", level, message });

function fail(error: unknown) {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  fatal = message;
  log("error", `PiDurable JavaScript exception: ${message}`);
  post({ type: "fatal", message });
}

function harnessObject() {
  return runInContext("OxDurable", context!) as Harness;
}

function deliver(id: number, json: string, error: string | null) {
  pending.delete(id);
  cancelled.delete(id);
  try { harnessObject().deliver(id, json, error); } catch (failure) { fail(failure); }
}

function native(id: number, json: string) {
  let request: { method?: unknown; params?: unknown };
  try { request = JSON.parse(json); } catch { deliver(id, "null", "Invalid native request"); return; }
  const { method, params } = request;
  if (typeof method !== "string" || !params || typeof params !== "object") { deliver(id, "null", "Invalid native request"); return; }
  const fields = params as Record<string, unknown>;
  setImmediate(() => {
    try {
      if (method === "sql") {
        if (typeof fields.op !== "string" || typeof fields.sql !== "string" || !Array.isArray(fields.params)) throw new Error("Invalid SQL request");
        deliver(id, JSON.stringify(database.perform(fields.op, fields.sql, fields.params)), null);
      } else if (method === "uuid") deliver(id, JSON.stringify(randomUUID().toUpperCase()), null);
      else if (method === "report") {
        log("warning", `PiDurable report: ${typeof fields.message === "string" ? fields.message : "unknown"}`);
        deliver(id, "null", null);
      } else {
        if (cancelled.has(id)) { deliver(id, "null", "Native operation cancelled"); return; }
        pending.add(id);
        post({ type: "native", id, method, params: JSON.stringify(fields) });
      }
    } catch (error) { deliver(id, "null", errorText(error)); }
  });
}

function install() {
  const globals = {
    __oxDurableRandomBytes: (count: number) => {
      if (!Number.isInteger(count) || count < 0 || count > 65_536) return null;
      return Array.from(randomBytes(count));
    },
    __oxDurableLog: (level: string, message: string) => log(level === "error" ? "error" : level === "warning" ? "warning" : "debug", `PiDurable: ${message}`),
    __oxDurableRequest: (id: number, json: string) => {
      if (id === 0) {
        try {
          const target = (JSON.parse(json) as { params?: { id?: unknown } }).params?.id;
          if (typeof target === "number") {
            cancelled.add(target);
            if (pending.has(target)) post({ type: "cancel", id: target });
          }
        } catch (error) { log("warning", `PiDurable cancel request invalid error=${String(error)}`); }
        return;
      }
      native(id, json);
    },
    __oxDurableComplete: (id: number, json: string | null, error: string | null) => post({ type: "complete", id, json, error }),
    __oxDurableTimer: (callback: () => void, milliseconds: number) => {
      const id = ++nextTimer;
      timers.set(id, setTimeout(() => {
        if (!timers.delete(id)) return;
        try { callback(); } catch (error) { fail(error); }
      }, Math.max(1, Number(milliseconds) || 0)));
      return id;
    },
    __oxDurableClearTimer: (id: number) => {
      const timer = timers.get(id);
      if (timer) clearTimeout(timer);
      timers.delete(id);
    },
    __oxDurableNow: () => performance.now(),
  };
  context = createContext(globals, { name: "ox-durable" });
  runInContext(readFileSync(harness, "utf8"), context, { filename: "ox-trusted://harness.js" });
  runInContext(`globalThis.__oxDurableCommand = (entry, json, id) => {
    Promise.resolve().then(() => OxDurable[entry](JSON.parse(json))).then(
      value => __oxDurableComplete(id, JSON.stringify(value), null),
      error => __oxDurableComplete(id, null, typeof error.code === 'string' && typeof error.recovery === 'string'
        ? JSON.stringify({ code: error.code, message: error.message, recovery: error.recovery })
        : String(error) + '\\n' + (error.stack || ''))
    );
  };`, context, { filename: "ox-trusted://durable-command.js" });
  log("info", "PiDurable trusted context opened");
}

port.on("message", (message: WorkerInbound) => {
  if (message.type === "dispose") {
    fatal = "Durable runtime closed; reacquire after reopening";
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    try { database.perform("close", "", []); } catch (error) { log("error", `PiDurable database disposal failed: ${String(error)}`); }
    context = undefined;
    post({ type: "disposed" });
    return;
  }
  if (message.type === "command") {
    try {
      if (fatal) throw new Error(fatal);
      if (!context) install();
      const command = runInContext("__oxDurableCommand", context!) as (entry: string, json: string, id: number) => void;
      command(message.entry, message.json, message.id);
    } catch (error) {
      if (!fatal && !context) fail(error);
      post({ type: "complete", id: message.id, json: null, error: errorText(error) });
    }
    return;
  }
  if (message.type === "erase") { database.erase(); return; }
  if (!context || fatal) return;
  if (message.type === "deliver") { deliver(message.id, message.json, message.error); return; }
  if (!pending.has(message.id) || cancelled.has(message.id)) return;
  try { harnessObject().streamEvent(message.id, message.json); } catch (error) { fail(error); }
});
