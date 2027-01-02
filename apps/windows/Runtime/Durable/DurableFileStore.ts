import { createHash, randomUUID, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readdir, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import type { FileMutation } from "../../../../packages/agent/src/profile/file-store";
import type { DiskFiles } from "../Storage/StorageRoot";
import { confined, isMissing, fileBytes, newID } from "../Storage/StorageRoot";
import { Log } from "../../Diagnostics/Logging";

type Record = { path: string; size: number; sha256: string };
type Transfer =
  | { kind: "read"; file: FileHandle; size: number; offset: number; hash: Hash }
  | { kind: "write"; file: FileHandle; path: string; stage: string; size: number; offset: number; hash: Hash };

const chunkSize = 128 * 1024;
const storedBytes = 4 * 1024 * 1024 * 1024;
const transferLimit = 4;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const payloadPattern = /^artifacts\/payload-([0-9a-f]{64})\.json$/;

export class DurableFileStore {
  private transfers = new Map<string, Transfer>();
  private closed = false;

  constructor(private readonly root: string, private readonly backend: DiskFiles) {}

  async perform(params: { [key: string]: unknown }): Promise<unknown> {
    const op = params.op;
    if (typeof op !== "string") throw failure("Invalid file operation");
    if (op === "close") { await this.close(); return null; }
    if (this.closed) throw failure("File owner closed; reacquire after reopening");
    switch (op) {
      case "conversationDecode": throw failure("Predecessor conversation archives are not supported on Windows");
      case "filesInventory": return this.backend.snapshot((params.files ?? []) as never, typeof params.prefix === "string" ? params.prefix : "");
      case "filesVerify": await this.backend.verify(record(params)); return null;
      case "filesSweep":
        if (this.transfers.size) throw failure("Cannot sweep active file transfers");
        await this.backend.sweep();
        return null;
      case "inventory": return this.legacyInventory();
      case "filesApply": return this.apply(operations(params));
      case "filesPreparePending": await this.backend.apply(operations(params)); Log.agent.info(`Filesystem.recovery predecessor operations=${operations(params).length}`); return null;
      case "filesValidate": await this.backend.validate(operations(params)); return null;
      case "filesDuplicate": {
        const copy = await this.backend.duplicate(record(params));
        Log.agent.info(`Filesystem.duplicate bytes=${copy.size}`);
        return copy;
      }
      case "filesReadRange":
      case "payloadVerify": {
        const target = record(params);
        if (op === "payloadVerify" && !payloadPattern.test(target.path)) throw failure("Invalid predecessor payload");
        await this.backend.verify(target);
        if (op === "payloadVerify") return null;
        const offset = integer(params.offset), length = integer(params.length);
        if (length > fileBytes) throw failure("File range exceeds the read limit");
        if (offset < 0 || length < 0 || offset + length > target.size) throw failure("File range is outside its contents");
        return this.backend.readRange(target, offset, length);
      }
      case "release":
        if (typeof params.token === "string") await this.release(params.token);
        return null;
      case "filesOpen":
      case "open": return this.openRead(params);
      case "filesStage":
      case "begin": return this.openWrite(op, params);
      case "flush": {
        const file = await open(await this.backend.resolve(legacyPath(params.path)), readFlags);
        try { await file.sync(); } finally { await file.close(); }
        return null;
      }
    }
    const token = params.token;
    const transfer = typeof token === "string" ? this.transfers.get(token) : undefined;
    if (!transfer || typeof token !== "string") throw failure("File transfer expired");
    if (op === "write" || op === "read") {
      if (integer(params.offset) !== transfer.offset) throw failure("Invalid file offset");
      if (op === "write") {
        const bytes = params.bytes;
        if (transfer.kind !== "write" || !Array.isArray(bytes) || !bytes.length || bytes.length > chunkSize || transfer.offset + bytes.length > transfer.size) throw failure("Invalid file write");
        const data = Uint8Array.from(bytes as number[]);
        let written = 0;
        while (written < data.length) written += (await transfer.file.write(data, written, data.length - written, transfer.offset + written)).bytesWritten;
        transfer.hash.update(data);
        transfer.offset += data.length;
        return null;
      }
      const length = integer(params.length);
      if (transfer.kind !== "read" || length < 1 || length > chunkSize || transfer.offset + length > transfer.size) throw failure("Invalid file read");
      const data = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await transfer.file.read(data, read, length - read, transfer.offset + read);
        if (!bytesRead) throw failure("File range was truncated");
        read += bytesRead;
      }
      transfer.hash.update(data);
      transfer.offset += length;
      return Array.from(data);
    }
    if (transfer.offset !== transfer.size) throw failure("File transfer is incomplete");
    const digest = transfer.hash.copy().digest("hex");
    if (op === "verify") {
      if (transfer.kind !== "read" || params.sha256 !== digest) throw failure("File digest does not match committed metadata");
      return null;
    }
    if (op === "publish" && transfer.kind === "write") {
      await transfer.file.sync();
      await transfer.file.close();
      this.transfers.delete(token);
      try { await link(transfer.stage, await this.backend.resolve(transfer.path)); }
      catch (error) { throw failure((error as NodeJS.ErrnoException).code === "EEXIST" ? "Stage destination already exists" : String(error)); }
      finally { await rm(transfer.stage, { force: true }); }
      return { path: transfer.path, size: transfer.size, sha256: digest };
    }
    throw failure("Unknown file operation");
  }

  async close() {
    if (this.closed) return;
    for (const token of [...this.transfers.keys()]) await this.release(token);
    this.closed = true;
  }

  private async apply(mutations: FileMutation[]) {
    try { return await this.backend.apply(mutations) ?? null; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (mutations.every(operation => operation.op === "trash") || ["ENOENT", "EEXIST", "ENOTEMPTY", "EACCES", "EPERM", "ELOOP"].includes(code ?? "")) {
        Log.agent.warning(`Filesystem.recovery conflict operations=${mutations.length} code=${code ?? "unknown"}`);
        return { conflict: true };
      }
      throw error;
    }
  }

  private async legacyInventory() {
    try {
      const entries = await readdir(await confined(this.root, "artifacts"), { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && !entry.name.startsWith(".")).map(entry => "artifacts/" + entry.name);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  private async openRead(params: { [key: string]: unknown }) {
    const path = params.path, size = integer(params.size);
    if (this.transfers.size >= transferLimit || typeof path !== "string" || size < 0 || size > storedBytes) throw failure("Invalid file read");
    const file = await open(await this.backend.resolve(params.op === "open" ? legacyPath(path) : path), readFlags);
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== size) {
      await file.close();
      throw failure("File size mismatch");
    }
    const token = newID();
    this.transfers.set(token, { kind: "read", file, size, offset: 0, hash: createHash("sha256") });
    return token;
  }

  private async openWrite(op: "filesStage" | "begin", params: { [key: string]: unknown }) {
    const size = integer(params.size);
    if (this.transfers.size >= transferLimit || size < 0 || size > storedBytes) throw failure("File size or transfer limit exceeded");
    const token = newID();
    const path = op === "filesStage" ? ".ox/staging/" + randomUUID() : legacyPath(params.path);
    const target = await this.backend.resolve(path);
    const stage = `${dirname(target)}/.write-${token}`;
    await mkdir(dirname(stage), { recursive: true });
    const file = await open(stage, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
    this.transfers.set(token, { kind: "write", file, path, stage, size, offset: 0, hash: createHash("sha256") });
    return token;
  }

  private async release(token: string) {
    const transfer = this.transfers.get(token);
    if (!transfer) return;
    this.transfers.delete(token);
    await transfer.file.close().catch(error => Log.agent.warning(`Filesystem.transfer closeFailed error=${String(error)}`));
    if (transfer.kind === "write") await rm(transfer.stage, { force: true }).catch(error => Log.agent.warning(`Filesystem.staging cleanupFailed error=${String(error)}`));
  }
}

function legacyPath(path: unknown) {
  if (typeof path !== "string" || !path.startsWith("artifacts/")) throw failure("Expected a predecessor file path");
  const name = path.slice(10);
  if (!name || name.startsWith(".") || Buffer.byteLength(name) > 240 || /[/\\\x00-\x1f\x7f]/.test(name)) throw failure("Invalid predecessor filename");
  return path;
}

function record(params: { [key: string]: unknown }): Record {
  const { path, sha256 } = params, size = integer(params.size);
  if (typeof path !== "string" || typeof sha256 !== "string" || size < 0) throw failure("Invalid file verification");
  return { path, size, sha256 };
}

function operations(params: { [key: string]: unknown }) {
  if (!Array.isArray(params.operations)) throw failure("Invalid file operations");
  return params.operations as FileMutation[];
}

function integer(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : -1;
}

function failure(message: string) {
  return Object.assign(new Error(message), { domain: "OxDurableFiles" });
}
