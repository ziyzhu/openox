import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { DurableWorkerData, WorkerInbound, WorkerOutbound } from "../../Windows/DurableWorker";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { DurableFileStore } from "./DurableFileStore";

export type NativeHandler = (method: string, params: Record<string, unknown>, stream: (event: unknown) => void, signal: AbortSignal) => Promise<unknown>;
export type JSONObject = Record<string, unknown>;

export class OxFunctionFailure extends Error {
  constructor(readonly code: string, message: string, readonly recovery: string) { super(message); }
}

type Phase =
  | { kind: "idle" }
  | { kind: "running"; worker: Worker }
  | { kind: "closed"; reason: string };

const fileBytes = 512 * 1024 * 1024;
const chunkSize = 128 * 1024;

export class DurableRuntime {
  static bundle = "";
  private phase: Phase = { kind: "idle" };
  private nextID = 0;
  private calls = new Map<number, { resolve(json: string): void; reject(error: Error): void }>();
  private tasks = new Map<number, AbortController>();

  constructor(private readonly database: string, readonly files: DurableFileStore | undefined, private readonly nativeHandler?: NativeHandler) {}

  async command<T = unknown>(value: JSONObject): Promise<T> {
    return JSON.parse(await this.raw(JSON.stringify(value))) as T;
  }

  raw(json: string, entry = "agentCommand") {
    if (entry !== "agentCommand") return Promise.reject(new Error("Unavailable trusted entry point"));
    const worker = this.worker();
    const id = ++this.nextID;
    return new Promise<string>((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.post(worker, { type: "command", id, entry, json });
    });
  }

  async publishFile(data: Uint8Array, filename: string, reference?: { conversationID?: number } | null) {
    const directory = typeof reference?.conversationID === "number" ? `conversations/${reference.conversationID}/` : "imports/";
    return this.writeFile(data, directory + filename);
  }

  async writeFile(data: Uint8Array, path: string, signal?: AbortSignal) {
    const files = this.requireFiles();
    if (data.length > fileBytes) throw new Error("File exceeds size limit");
    signal?.throwIfAborted();
    const token = await files.perform({ op: "filesStage", size: data.length }) as string;
    let staged: unknown;
    try {
      for (let offset = 0; offset < data.length; offset += chunkSize) {
        signal?.throwIfAborted();
        await files.perform({ op: "write", token, offset, bytes: Array.from(data.subarray(offset, offset + chunkSize)) });
      }
      signal?.throwIfAborted();
      staged = await files.perform({ op: "publish", token });
    } finally { await files.perform({ op: "release", token }); }
    const result = await this.command<JSONObject>({ action: "fileWriteStaged", path, file: staged });
    Log.agent.info(`Filesystem.publish bytes=${data.length} chunked=true`);
    return result;
  }

  async readFile(file: JSONObject, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const reference = [file.id, file.reference, file.path].find(value => typeof value === "string");
    if (typeof reference !== "string") throw new Error("Invalid file reference");
    const current = await this.command<{ file?: JSONObject | null }>({ action: "fileStat", path: reference });
    const fields = current.file;
    const size = fields?.size;
    if (!fields || typeof fields.path !== "string" || typeof size !== "number" || typeof fields.sha256 !== "string" || size < 0 || size > fileBytes) throw new Error("File unavailable");
    for (const key of ["path", "size", "sha256"]) {
      if (file[key] !== undefined && file[key] !== fields[key]) throw new Error("File changed while preparing read; reacquire its metadata");
    }
    const files = this.requireFiles();
    const token = await files.perform({ op: fields.id === undefined ? "open" : "filesOpen", path: fields.path, size }) as string;
    try {
      const data = new Uint8Array(size);
      for (let offset = 0; offset < size;) {
        signal?.throwIfAborted();
        const length = Math.min(chunkSize, size - offset);
        const bytes = await files.perform({ op: "read", token, offset, length }) as number[];
        if (bytes.length !== length) throw new Error("File read incomplete");
        data.set(bytes, offset);
        offset += length;
      }
      await files.perform({ op: "verify", token, sha256: fields.sha256 });
      signal?.throwIfAborted();
      return data;
    } finally { await files.perform({ op: "release", token }); }
  }

  erase() {
    if (this.phase.kind === "running") this.post(this.phase.worker, { type: "erase" });
  }

  async dispose() {
    const phase = this.phase;
    const reason = "Durable runtime closed; reacquire after reopening";
    this.phase = { kind: "closed", reason };
    for (const call of this.calls.values()) call.reject(new Error(reason));
    this.calls.clear();
    for (const task of this.tasks.values()) task.abort();
    this.tasks.clear();
    if (phase.kind === "running") {
      const disposed = new Promise<void>(resolve => phase.worker.once("message", (message: WorkerOutbound) => { if (message.type === "disposed") resolve(); }));
      this.post(phase.worker, { type: "dispose" });
      await Promise.race([disposed, new Promise(resolve => setTimeout(resolve, 5000))]);
      await phase.worker.terminate();
    }
    await this.files?.close().catch(error => Log.agent.error(`PiDurable file disposal failed: ${errorText(error)}`));
  }

  private requireFiles() {
    if (!this.files) throw new Error("No physical filesystem owner");
    return this.files;
  }

  private worker() {
    if (this.phase.kind === "closed") throw new Error(this.phase.reason);
    if (this.phase.kind === "running") return this.phase.worker;
    const data: DurableWorkerData = { harness: join(DurableRuntime.bundle, "harness.js"), database: this.database };
    const worker = new Worker(join(__dirname, "durable-worker.cjs"), { workerData: data });
    worker.on("message", (message: WorkerOutbound) => this.receive(worker, message));
    worker.on("error", error => this.fail(`PiDurable worker failed: ${errorText(error)}`));
    worker.on("exit", code => { if (this.phase.kind === "running" && this.phase.worker === worker) this.fail(`PiDurable worker exited code=${code}`); });
    this.phase = { kind: "running", worker };
    return worker;
  }

  private fail(message: string) {
    Log.agent.error(message);
    this.phase = { kind: "closed", reason: message };
    for (const call of this.calls.values()) call.reject(new Error(message));
    this.calls.clear();
    for (const task of this.tasks.values()) task.abort();
    this.tasks.clear();
  }

  private post(worker: Worker, message: WorkerInbound) { worker.postMessage(message); }

  private receive(worker: Worker, message: WorkerOutbound) {
    switch (message.type) {
      case "complete": {
        const call = this.calls.get(message.id);
        if (!call) return;
        this.calls.delete(message.id);
        if (message.error === null) { call.resolve(message.json ?? "null"); return; }
        try {
          const value = JSON.parse(message.error) as { code?: unknown; message?: unknown; recovery?: unknown };
          if (typeof value.code === "string" && typeof value.message === "string" && typeof value.recovery === "string") {
            call.reject(new OxFunctionFailure(value.code, value.message, value.recovery));
            return;
          }
        } catch {}
        call.reject(new Error(message.error));
        return;
      }
      case "native": void this.native(worker, message.id, message.method, message.params); return;
      case "cancel": this.tasks.get(message.id)?.abort(); return;
      case "log": Log.agent[message.level](message.message); return;
      case "fatal": {
        const reason = message.message;
        for (const call of this.calls.values()) call.reject(new Error(reason));
        this.calls.clear();
        return;
      }
      case "disposed": return;
    }
  }

  private async native(worker: Worker, id: number, method: string, json: string) {
    const controller = new AbortController();
    this.tasks.set(id, controller);
    const finish = (value: unknown, error: string | null) => {
      if (!this.tasks.delete(id) || this.phase.kind !== "running" || this.phase.worker !== worker) return;
      this.post(worker, { type: "deliver", id, json: error === null ? JSON.stringify(value ?? null) : "null", error });
    };
    try {
      const params = JSON.parse(json) as JSONObject;
      if (method === "files") {
        finish(await this.requireFiles().perform(params), null);
        return;
      }
      if (!this.nativeHandler) throw new Error("Unavailable native capability");
      const value = await this.nativeHandler(method, params, event => {
        if (this.tasks.get(id) === controller && !controller.signal.aborted) this.post(worker, { type: "stream", id, json: JSON.stringify(event) });
      }, controller.signal);
      finish(value, null);
    } catch (error) {
      finish(null, error instanceof OxFunctionFailure ? JSON.stringify({ code: error.code, message: error.message, recovery: error.recovery }) : errorText(error));
    }
  }
}
