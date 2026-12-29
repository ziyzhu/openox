import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, lstatSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { copyFile, cp, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { FileRecord, ProfileFileBackend, ProfileFileRecord } from "@openox/agent";
import { FileError } from "@earendil-works/pi-durable/env";
import type { FileMutation, FileObservation, InventoryProblem } from "../../../../packages/agent/src/profile/file-store";
import { fileBytes } from "../../Windows/Shared/contracts";

export { fileBytes };
export const newID = () => randomUUID().toUpperCase();
export const validID = (id: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

export function isMissing(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function exists(path: string) {
  return lstat(path).catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  });
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) { if (isMissing(error)) return fallback; throw error; }
}

export async function atomicWrite(path: string, content: string | Uint8Array, check?: () => void) {
  await mkdir(dirname(path), { recursive: true });
  const temp = join(dirname(path), ".ox-write-" + randomUUID());
  let installed = false;
  try {
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    if (check) {
      check();
      renameSync(temp, path);
    } else await rename(temp, path);
    installed = true;
  } finally { if (!installed) await rm(temp, { force: true }); }
}

export function jsonWrite(path: string, value: unknown, check?: () => void) {
  return atomicWrite(path, JSON.stringify(value, null, 2) + "\n", check);
}

export function profilePath(path: string) {
  const parts = path.replace(/^\/+|\/+$/g, "").split("/");
  if (!parts[0]) return "";
  if (parts.length > 64 || parts.some(part => !part || part === "." || part === ".." || /[\\:*?"<>|\x00-\x1f]/u.test(part) ||
    /[. ]$/.test(part) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) throw new Error("Invalid Windows file path");
  return parts.join("/");
}

export async function confined(root: string, input: string) {
  const parts = profilePath(input).split("/").filter(Boolean);
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const entry = await exists(path);
    if (entry?.isSymbolicLink()) throw new Error("Symbolic links and junctions are outside this folder grant");
    if (entry && /~\d/.test(part) && basename(await realpath(path)).toLowerCase() !== part.toLowerCase()) {
      throw new FileError("permission_denied", "Use the full file name instead of its Windows short name", input);
    }
  }
  return path;
}

export function inside(root: string, path: string) {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
}

export async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export const bytesHash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function isUserFileName(name: string) {
  return !/^(?:\.ox$|\.files$|\.ox-(?:write|stage|move|removal|transfer)-|\.stage-|~\$)/i.test(name);
}

function isPublic(path: string) {
  return path.toLowerCase() !== "artifacts/.saved.json" && path.split("/").every(isUserFileName) &&
    !/^(?:state\.sqlite(?:-.+)?|profile\.json|skill-selections\.json|payloads|staging|services|repositories|mounts|files|history|chats)(?:\/|$)/i.test(path);
}

function inventoryStamp(stat: Stats) {
  return [stat.dev, stat.ino, stat.size, stat.birthtimeMs, stat.mtimeMs, stat.ctimeMs].join(":");
}

const openReadFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export async function mountedFilePath(root: string, relative: string) {
  const path = profilePath(relative);
  if (!path.split("/").every(isUserFileName)) throw new FileError("permission_denied", "Private file metadata and staging files are unavailable", path);
  if (await realpath(root) !== root) throw new Error("The granted folder has moved or changed.");
  return confined(root, path);
}

export async function readMountedFile(resolve: () => Promise<string>, maximum: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = await resolve();
  const stat = await exists(file);
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > maximum) throw new Error("The mounted file is unavailable or exceeds the read limit.");
  const handle = await open(file, openReadFlags);
  let bytes: Buffer;
  let stamp: string;
  try {
    const opened = await handle.stat();
    stamp = inventoryStamp(opened);
    if (!opened.isFile() || opened.nlink !== 1 || stamp !== inventoryStamp(stat)) throw new Error("The mounted file changed while opening.");
    bytes = Buffer.alloc(opened.size);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, 256 * 1024), offset);
      if (!bytesRead) throw new Error("The mounted file changed while reading.");
      offset += bytesRead;
    }
    const current = await handle.stat();
    if (current.nlink !== 1 || inventoryStamp(current) !== stamp) throw new Error("The mounted file changed while reading.");
  } finally { await handle.close(); }
  if (await resolve() !== file) throw new Error("The mounted file changed while reading.");
  const visible = lstatSync(file, { throwIfNoEntry: false });
  if (!visible?.isFile() || visible.nlink !== 1 || inventoryStamp(visible) !== stamp) throw new Error("The mounted file changed while reading.");
  signal?.throwIfAborted();
  return bytes;
}

async function observeFile(target: string, path: string, stat: Stats, stamp: string, signal?: AbortSignal) {
  const file = await open(target, openReadFlags);
  const changed = () => Object.assign(new Error("A Profile file changed during inspection: " + path), { code: "EBUSY" });
  try {
    const verify = async () => {
      signal?.throwIfAborted();
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || inventoryStamp(info) !== stamp) throw changed();
    };
    await verify();
    const hash = createHash("sha256");
    const textLimit = path === "MEMORY.md" ? 512 * 1024 : 200 * 1024;
    const text = stat.size <= textLimit ? Buffer.alloc(stat.size) : undefined;
    const buffer = text ?? Buffer.alloc(128 * 1024);
    for (let offset = 0; offset < stat.size;) {
      signal?.throwIfAborted();
      const start = text ? offset : 0;
      const { bytesRead } = await file.read(buffer, start, Math.min(buffer.length - start, stat.size - offset), offset);
      if (!bytesRead) throw changed();
      hash.update(buffer.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    await verify();
    const sha256 = hash.digest("hex");
    if (!text || text.includes(0)) return { sha256, binary: true };
    try { new TextDecoder("utf-8", { fatal: true }).decode(text); }
    catch { return { sha256, binary: true }; }
    return { sha256, binary: false };
  } finally { await file.close(); }
}

async function publishNewFile(source: string, target: string) {
  try { await link(source, target); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EINVAL", "EXDEV", "EMLINK"].includes(code ?? "")) throw error;
    try { await copyFile(source, target, constants.COPYFILE_EXCL); }
    catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw failure;
    }
  }
  return true;
}

export class DiskFiles implements ProfileFileBackend {
  constructor(private root: string, private trash: (path: string) => Promise<void>) {}

  private async publicPath(path: string, recoverMove = false) {
    const name = profilePath(path);
    if (!name || !isPublic(name)) throw new Error("The path is outside public Profile storage");
    const target = await confined(this.root, name);
    const stat = await exists(target);
    if (!recoverMove && stat?.isFile() && stat.nlink !== 1) throw new Error("Hard-linked files are outside Profile storage");
    return target;
  }

  async resolve(path: string) {
    if (/^\.ox\/staging\/[a-f0-9-]{36}$/.test(path)) return confined(this.root, path);
    const payload = /^(?:artifacts|payloads)\/(payload-[a-f0-9]{64}\.json)$/.exec(path);
    if (payload) return confined(this.root, ".ox/payloads/" + payload[1]);
    return this.publicPath(path);
  }

  async stage(bytes: Uint8Array) {
    const path = ".ox/staging/" + randomUUID();
    await atomicWrite(await confined(this.root, path), bytes);
    return { path, size: bytes.length, sha256: bytesHash(bytes) };
  }

  async stageStream(chunks: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
    const path = ".ox/staging/" + randomUUID();
    const target = await confined(this.root, path);
    await mkdir(dirname(target), { recursive: true });
    const file = await open(target, "wx", 0o600);
    try {
      const hash = createHash("sha256");
      let size = 0;
      try {
        for await (const chunk of chunks) {
          signal?.throwIfAborted();
          await file.writeFile(chunk);
          hash.update(chunk);
          size += chunk.length;
        }
        signal?.throwIfAborted();
      } finally { await file.close(); }
      return { path, size, sha256: hash.digest("hex") };
    } catch (error) {
      await rm(target, { force: true });
      throw error;
    }
  }

  async duplicate(record: { path: string; size: number; sha256: string }) {
    return this.stageStream(this.verifiedChunks(record));
  }

  async validate(operations: FileMutation[]) {
    for (const operation of operations) {
      if (operation.path.startsWith("payloads/")) await this.resolve(operation.path);
      else {
        const target = await this.publicPath(operation.path);
        if (operation.op === "mkdir" && await exists(target)) throw new Error("The destination directory already exists.");
      }
      if ("source" in operation) await this.resolve(operation.source);
    }
    if (!await this.removableDirectories(operations)) throw new Error("A folder contains files outside the Profile operation.");
    if (!await this.moveSourcesMatch(operations, false)) throw new Error("The move conflicts with existing Profile files.");
  }

  async validateTransferSource(root: string, entries: ReadonlySet<string>) {
    const directories = [root];
    for (const path of directories) {
      for (const entry of await readdir(await this.publicPath(path), { withFileTypes: true })) {
        const child = path + "/" + entry.name;
        if (!entries.has(child) || !entry.isFile() && !entry.isDirectory()) throw new Error("The source folder contains files outside the Profile operation.");
        if (entry.isDirectory()) directories.push(child);
      }
    }
  }

  private async matches(path: string, record: { size: number; sha256: string }) {
    const info = await exists(path);
    return !!info?.isFile() && info.size === record.size && await digest(path) === record.sha256;
  }

  private async moveSource(item: Extract<FileMutation, { op: "move" }>) {
    const [source, target] = await Promise.all([this.publicPath(item.source, true), this.publicPath(item.path, true)]);
    const [before, destination] = await Promise.all([exists(source), exists(target)]);
    if (!before) {
      if (destination?.nlink === 1 && await this.matches(target, item)) return { source, target, moved: true as const };
      return;
    }
    if (!before.isFile()) return;
    const recovered = !!destination?.isFile() && before.nlink === 2 && destination.nlink === 2 &&
      destination.dev === before.dev && destination.ino === before.ino;
    if (!recovered && (destination || before.nlink !== 1)) return;
    if (await this.matches(source, item)) return { source, target, moved: false as const, recovered, before };
  }

  private async moveSourcesMatch(operations: FileMutation[], recovering: boolean) {
    for (const item of operations) {
      if (item.op !== "move") continue;
      if (recovering) {
        if (!await this.moveSource(item)) return false;
      } else {
        const source = await this.publicPath(item.source), target = await this.publicPath(item.path);
        if (!(await exists(source))?.isFile() || await exists(target)) return false;
      }
    }
    return true;
  }

  private async applyMove(item: Extract<FileMutation, { op: "move" }>) {
    const state = await this.moveSource(item);
    if (!state) return false;
    if (state.moved) return true;
    const { source, target, before, recovered } = state;
    await mkdir(dirname(target), { recursive: true });
    if (!recovered && !await publishNewFile(source, target)) return false;
    const [current, published] = await Promise.all([exists(source), exists(target)]);
    const original = current?.isFile() && current.dev === before.dev && current.ino === before.ino &&
      current.size === before.size && current.mtimeMs === before.mtimeMs;
    const linked = !!published?.isFile() && published.dev === before.dev && published.ino === before.ino && published.nlink === 2;
    const copied = !linked && !!published?.isFile() && published.nlink === 1 && await this.matches(target, item);
    const stillCurrent = (path: string, expected: typeof current) => {
      const info = lstatSync(path, { throwIfNoEntry: false });
      return !!expected && !!info?.isFile() && info.dev === expected.dev && info.ino === expected.ino &&
        info.size === expected.size && info.mtimeMs === expected.mtimeMs && info.ctimeMs === expected.ctimeMs;
    };
    if (original && (linked || copied) && stillCurrent(target, published) && stillCurrent(source, current)) {
      try { unlinkSync(source); return true; }
      catch {
        if (stillCurrent(target, published)) unlinkSync(target);
        return false;
      }
    }
    if (!recovered && (linked || copied) && stillCurrent(target, published)) unlinkSync(target);
    return false;
  }

  private async removableDirectories(operations: FileMutation[]) {
    const removed = new Set(operations.flatMap(item => item.op === "move" ? [item.source] : item.op === "remove" ? [item.path] : []));
    for (const item of operations) {
      if (item.op !== "remove" || !item.directory) continue;
      const path = await this.publicPath(item.path);
      if (!(await exists(path))?.isDirectory()) continue;
      if ((await readdir(path)).some(name => !removed.has(item.path + "/" + name))) return false;
    }
    return true;
  }

  private async publishExclusive(operation: Extract<FileMutation, { op: "replace" }>, resume: boolean) {
    const name = profilePath(operation.path);
    if (!name || !isPublic(name) || operation.previous !== null || !/^\.ox\/staging\/[a-f0-9-]{36}$/.test(operation.source)) {
      throw new Error("Invalid exclusive Profile publication");
    }
    const source = await this.resolve(operation.source);
    const target = await confined(this.root, name);
    const [staging, destination] = await Promise.all([exists(source), exists(target)]);
    const matches = async (path: string, value: typeof staging) =>
      value?.isFile() && value.size === operation.size && await digest(path) === operation.sha256;
    if (!resume && destination) return false;
    if (!staging) return destination?.nlink === 1 && await matches(target, destination);
    if (!await matches(source, staging)) return false;
    if (destination) {
      const ownLink = destination.dev === staging.dev && destination.ino === staging.ino && destination.nlink === 2 && staging.nlink === 2;
      if (!ownLink && !(staging.nlink === 1 && destination.nlink === 1 && await matches(target, destination))) return false;
    } else {
      if (staging.nlink !== 1) return false;
      await mkdir(dirname(target), { recursive: true });
      if (!await publishNewFile(source, target)) return false;
    }
    await rm(source, { force: true });
    return true;
  }

  async apply(operations: FileMutation[], resume = true) {
    if (!await this.removableDirectories(operations) || !await this.moveSourcesMatch(operations, true)) return { conflict: true };
    if (!resume) for (const operation of operations) {
      if (operation.op === "mkdir" && await exists(await this.publicPath(operation.path))) return { conflict: true };
    }
    const moving = operations.some(operation => operation.op === "move") ||
      operations.every(operation => operation.op === "mkdir" || operation.op === "remove" && operation.directory) &&
      operations.some(operation => operation.op === "mkdir") && operations.some(operation => operation.op === "remove");
    const moved: Extract<FileMutation, { op: "move" }>[] = [];
    const published: { path: string; dev: number; ino: number; ctimeMs: number }[] = [];
    const created: { path: string; dev: number; ino: number }[] = [];
    const removed: string[] = [];
    let complete = false;
    try {
      for (const operation of operations) {
        if (operation.op === "move") {
          if (!await this.applyMove(operation)) return { conflict: true };
          moved.push(operation);
          continue;
        }
        if (operation.op === "replace" && operation.exclusive) {
          if (!await this.publishExclusive(operation, resume)) return { conflict: true };
          if (!resume) {
            const target = await this.publicPath(operation.path);
            const item = await lstat(target);
            if (!item.isFile() || !await this.matches(target, operation)) return { conflict: true };
            published.push({ path: operation.path, dev: item.dev, ino: item.ino, ctimeMs: item.ctimeMs });
          }
          continue;
        }
        const target = operation.path.startsWith("payloads/") ? await this.resolve(operation.path) : await this.publicPath(operation.path);
        const stat = await exists(target);
        if (operation.op === "mkdir") {
          if (!moving && resume) await mkdir(target, { recursive: true });
          else if (!stat) {
            try { await mkdir(target); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === "EEXIST") return { conflict: true };
              throw error;
            }
            const info = await lstat(target);
            created.push({ path: operation.path, dev: info.dev, ino: info.ino });
          } else if (!resume || !stat.isDirectory()) return { conflict: true };
          continue;
        }
        if (operation.op === "remove" || operation.op === "trash") {
          if (!stat) continue;
          if (stat.isDirectory() !== operation.directory) return { conflict: true };
          if (operation.op === "trash") {
            if (operation.directory && !operation.recursive && (await readdir(target)).length) return { conflict: true };
            try { await this.trash(target); } catch { return { conflict: true }; }
          } else if (operation.directory) {
            try { await rmdir(target); if (moving) removed.push(operation.path); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { conflict: true };
            }
          } else await rm(target, { force: true });
          continue;
        }
        const source = await this.resolve(operation.source);
        if (!(await exists(source))) {
          if (await this.matches(target, operation)) continue;
          return { conflict: true };
        }
        if (!(await this.matches(source, operation))) return { conflict: true };
        if (stat && (!operation.previous || !(await this.matches(target, operation.previous)))) return { conflict: true };
        if (!stat && operation.previous) return { conflict: true };
        await mkdir(dirname(target), { recursive: true });
        const latest = lstatSync(target, { throwIfNoEntry: false });
        if (stat?.dev !== latest?.dev || stat?.ino !== latest?.ino || stat?.size !== latest?.size ||
          stat?.mtimeMs !== latest?.mtimeMs || stat?.ctimeMs !== latest?.ctimeMs) return { conflict: true };
        renameSync(source, target);
      }
      complete = true;
    } finally {
      if (!complete) {
        for (const path of removed.reverse()) {
          await this.publicPath(path).then(target => mkdir(target, { recursive: true })).catch(() => {});
        }
        for (const item of moved.reverse()) await this.applyMove({ ...item, path: item.source, source: item.path }).catch(() => false);
        for (const file of published.reverse()) {
          const path = await this.publicPath(file.path).catch(() => undefined);
          if (!path) continue;
          const info = lstatSync(path, { throwIfNoEntry: false });
          if (info?.isFile() && info.dev === file.dev && info.ino === file.ino && info.ctimeMs === file.ctimeMs) {
            try { unlinkSync(path); } catch {}
          }
        }
        for (const directory of created.reverse()) {
          const path = await this.publicPath(directory.path).catch(() => undefined);
          if (!path) continue;
          const current = await exists(path);
          if (current?.dev === directory.dev && current?.ino === directory.ino) await rmdir(path).catch(() => {});
        }
      }
    }
  }

  async snapshot(knownFiles: ProfileFileRecord[], prefix = "", options?: { signal?: AbortSignal; reportUnavailable?: boolean }) {
    const signal = options?.signal;
    const files: FileObservation[] = [];
    const directories: string[] = [];
    const unavailable: InventoryProblem[] = [];
    const known = new Map(knownFiles.map(file => [file.path, file]));
    const walk = async (path: string): Promise<void> => {
      signal?.throwIfAborted();
      if (path && !isPublic(path)) return;
      if (files.length + directories.length >= 10_000) throw new Error("Profile folder contains too many entries");
      try {
        const target = await confined(this.root, path);
        const stat = await exists(target);
        if (!stat || stat.isSymbolicLink()) return;
        if (stat.isDirectory()) {
          if (path) directories.push(path);
          for (const entry of await readdir(target, { withFileTypes: true })) {
            if (!entry.isFile() && !entry.isDirectory()) continue;
            const child = path ? path + "/" + entry.name : entry.name;
            try { profilePath(child); } catch { continue; }
            await walk(child);
          }
        } else if (stat.isFile() && stat.nlink === 1 && stat.size <= 2 * 1024 ** 3) {
          const stamp = inventoryStamp(stat);
          const cached = known.get(path);
          const observation = cached?.stamp === stamp ? cached : await observeFile(target, path, stat, stamp, signal);
          files.push({ path, size: stat.size, sha256: observation.sha256, binary: observation.binary, mtime: stat.mtimeMs, stamp });
        }
      } catch (error) {
        signal?.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        if (!path || !options?.reportUnavailable) {
          if (code === "ENOENT") return;
          throw error;
        }
        if (code === "ENOENT" || code === "ENOTDIR") unavailable.push({ path, code: "not_found", message: "This item disappeared during inspection" });
        else if (code === "EACCES" || code === "EPERM") unavailable.push({ path, code: "permission_denied", message: "This item is inaccessible" });
        else if (code === "EBUSY" || code === "ELOOP") unavailable.push({ path, code: "unknown", message: "This item changed during inspection" });
        else throw error;
      }
    };
    await walk(profilePath(prefix));
    return { files, directories, unavailable };
  }

  async read(record: FileRecord) {
    if (record.size > fileBytes) throw new FileError("not_supported", "Read large files in ranges", record.path);
    const data = Buffer.alloc(record.size);
    let offset = 0;
    for await (const chunk of this.verifiedChunks(record)) {
      chunk.copy(data, offset);
      offset += chunk.length;
    }
    return data;
  }

  private async *verifiedChunks(record: FileRecord) {
    const file = await open(await this.resolve(record.path), openReadFlags);
    const changed = () => new FileError("unknown", "This Profile file changed before it could be read", record.path);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size !== record.size) throw changed();
      const hash = createHash("sha256");
      for (let offset = 0; offset < record.size;) {
        const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, record.size - offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) throw changed();
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        offset += bytesRead;
        yield chunk;
      }
      const after = await file.stat();
      if (after.nlink !== 1 || inventoryStamp(before) !== inventoryStamp(after) || hash.digest("hex") !== record.sha256) throw changed();
    } finally { await file.close(); }
  }

  async readRange(record: { path: string }, offset: number, length: number) {
    const file = await open(await this.resolve(record.path), "r");
    try {
      const result = Buffer.alloc(length);
      const { bytesRead } = await file.read(result, 0, length, offset);
      return result.subarray(0, bytesRead).toString("base64");
    } finally { await file.close(); }
  }

  async identifier() { return randomUUID(); }
  async inventory() { return (await this.snapshot([])).files.map(file => file.path); }
  async close() {}
  async sweep() { await rm(await confined(this.root, ".ox/staging"), { recursive: true, force: true }); }

  async verify(record: { path: string; size: number; sha256: string }) {
    const path = await this.resolve(record.path);
    const stat = await exists(path);
    if (!stat?.isFile() || stat.size !== record.size || await digest(path) !== record.sha256) throw new Error("Profile file changed or is unavailable");
  }
}
