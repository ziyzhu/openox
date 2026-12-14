import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, type Harness, type ConversationId, type EntryDraft } from "@earendil-works/pi-durable";
import { FileError, type FileInfo } from "@earendil-works/pi-durable/env";
import { canonical } from "../core/file-paths";
import type { FileRecord } from "./file-record";
import { RESERVED_SKILL_NAMES } from "@openox/protocol/skills";
import { ConversationReadState } from "./conversations";

export type FileMutation =
  | { op: "mkdir"; path: string }
  | { op: "replace"; path: string; source: string; size: number; sha256: string; previous: { size: number; sha256: string } | null; exclusive?: true }
  | { op: "move"; path: string; source: string; size: number; sha256: string }
  | { op: "remove"; path: string; directory: boolean }
  | { op: "trash"; path: string; directory: boolean; recursive: boolean };
export interface ProfileFileBackend {
  stage(bytes: Uint8Array): Promise<FileRecord>;
  duplicate(record: FileRecord): Promise<FileRecord>;
  apply(operations: FileMutation[], resume?: boolean): Promise<void | { conflict: boolean }>;
  snapshot(files: ProfileFileRecord[], prefix?: string, options?: { signal?: AbortSignal; reportUnavailable?: boolean }):
    Promise<{ files: FileObservation[]; directories: string[]; unavailable?: InventoryProblem[] }>;
  validate(operations: FileMutation[]): Promise<void>;
  validateTransferSource?(path: string, entries: ReadonlySet<string>): Promise<void>;
  read(record: FileRecord): Promise<Uint8Array>;
  readRange(record: FileRecord, offset: number, length: number): Promise<string>;
  close(): Promise<void>;
  identifier(): Promise<string>;
  inventory(): Promise<string[]>;
  verify(record: FileRecord): Promise<void>;
  sweep(): Promise<void>;
}
export type ProfileFileRecord = {
  path: string;
  size: number;
  sha256: string;
  id: string;
  aliases?: string[];
  binary: boolean;
  saved: boolean;
  mtime: number;
  owner: number | null;
  hidden?: boolean;
  stamp?: string;
}
export type FileObservation = FileRecord & { binary: boolean; mtime: number; stamp: string };
export type InventoryProblem = { path: string; code: "not_found" | "permission_denied" | "unknown"; message: string };
type FilePublication = { conversationId: ConversationId; entry: Pick<EntryDraft, "kind" | "data"> & { model?: JsonValue[] } };
type ProfileFileStateValue = {
  initialized: boolean;
  files: Record<string, ProfileFileRecord>;
  directories: string[];
  deletedConversations: number[];
  pending: FileMutation[];
  pendingIndex?: { files: Record<string, ProfileFileRecord | null>; directories: string[]; publication?: FilePublication } | null;
};
export const ProfileFileState = defineDoc<ProfileFileStateValue>({
  kind: "ox.workspace", version: 2, scope: "session",
  migrate: (value, fromVersion) => {
    if (fromVersion !== 1) throw new Error("Unsupported Profile file state version");
    return value as ProfileFileStateValue;
  },
  initial: () => ({ initialized: false, files: {}, directories: [], deletedConversations: [], pending: [], pendingIndex: null }),
  checkpointWhen: (_, ops, info) => info.deltasSinceBase >= 31 || JSON.stringify(ops).length > 64 * 1024,
});
type FileChanges = Record<string, ProfileFileRecord | null>;
const sameRecord = (a: ProfileFileRecord | undefined, b: ProfileFileRecord) => a !== undefined
  && ([...new Set([...Object.keys(a), ...Object.keys(b)])] as (keyof ProfileFileRecord)[])
    .every(key => JSON.stringify(a[key]) === JSON.stringify(b[key]));
function fileChanges(previous: Record<string, ProfileFileRecord>, next: Record<string, ProfileFileRecord>): FileChanges {
  const changes: FileChanges = {};
  for (const id of Object.keys(previous)) if (!(id in next)) changes[id] = null;
  for (const [id, file] of Object.entries(next)) if (previous[id] !== file && !sameRecord(previous[id], file)) changes[id] = file;
  return changes;
}
function applyFileChanges(files: Record<string, ProfileFileRecord>, changes: FileChanges) {
  for (const [id, file] of Object.entries(changes)) if (file) files[id] = file; else delete files[id];
}
function replaceDirectories(target: string[], next: readonly string[]) {
  const wanted = new Set(next);
  for (let index = target.length - 1; index >= 0; index--) if (!wanted.has(target[index]!)) target.splice(index, 1);
  const present = new Set(target);
  for (let index = 0; index < next.length; index++) {
    if (target[index] === next[index]) continue;
    if (present.has(next[index]!)) { target.splice(0, target.length, ...next); return; }
    target.splice(index, 0, next[index]!);
  }
  target.splice(next.length);
}
const context = BACKGROUND_CONTEXT;
const wholeFileBytes = 32 * 1024 * 1024;
const storedFileBytes = 2 * 1024 * 1024 * 1024;
const reserved = new Set(["payloads", "staging", "profile.json", "state.sqlite", "state.sqlite-wal", "state.sqlite-shm", "memory.md", "soul.md", "skill-selections.json", "skills", "services", "repositories", "mounts", "files", "history", "chats"]);
export const publicDocument = (path: string) => ["MEMORY.md", "SOUL.md"].includes(path) || path.startsWith("skills/");
export function documentPath(input: string) {
  const path = canonical(input);
  if (!publicDocument(path) || (path.startsWith("skills/") && (RESERVED_SKILL_NAMES as readonly string[]).includes(path.split("/")[1]!))) {
    throw new FileError("permission_denied", "Expected a writable Profile document", input);
  }
  if (path.split("/").some(part => new TextEncoder().encode(part).length > 240) || new TextEncoder().encode(path).length > 4096 || path.split("/").length > 64) throw new FileError("invalid", "Profile document path exceeds limits", input);
  return path;
}
export const conversationRecordPath = (path: string) => /^conversations\/(0|[1-9][0-9]*)\/(conversation\.json|turns\.jsonl)(?:\/|$)/.test(path);
export function workingFilePath(input: string) {
  const path = canonical(input);
  if (path.startsWith("skills/")) return documentPath(path);
  if (conversationRecordPath(path.toLowerCase())) throw new FileError("permission_denied", "Conversation records are read-only", input);
  const parts = path.split("/");
  if (!path || reserved.has(parts[0]!.toLowerCase()) || parts[0]!.toLowerCase().startsWith("state.sqlite-") || parts.some(part => new TextEncoder().encode(part).length > 240 || /[\x00-\x1f\x7f]/u.test(part)) || new TextEncoder().encode(path).length > 4096 || parts.length > 64) {
    throw new FileError("permission_denied", "Path is not writable Profile content", input);
  }
  if (parts[0] === "conversations" && (parts.length < 2 || !/^(0|[1-9][0-9]*)$/.test(parts[1]!) || !Number.isSafeInteger(Number(parts[1])))) {
    throw new FileError("invalid", "Expected a canonical conversation directory", input);
  }
  return path;
}
const parent = (path: string) => path.split("/").slice(0, -1).join("/");
const beneath = (path: string, root: string) => path === root || path.startsWith(root + "/");
const owner = (path: string) => path.startsWith("conversations/") ? Number(path.split("/")[1]) : null;
const managed = (path: string) => path === "conversations" || /^conversations\/[0-9]+$/.test(path);

export class ProfileFileStore {
  private tail: Promise<unknown> = Promise.resolve();
  private harness: Harness;
  private backend: ProfileFileBackend;
  private external: boolean;
  constructor(harness: Harness, backend: ProfileFileBackend, external = false) { this.harness = harness; this.backend = backend; this.external = external; }
  private serialize<T>(body: () => Promise<T>, signal?: AbortSignal, paths?: string[], references: boolean | "folders" = false) {
    const next = this.tail.then(async () => {
      signal?.throwIfAborted();
      await this.recover();
      signal?.throwIfAborted();
      if (this.external) {
        if (paths === undefined) await this.reconcile(false, "", signal);
        else {
          const state = references ? await this.state() : undefined;
          const prefixes = new Set(paths.map(input => {
            const path = (state && this.resolve(state, input))?.path;
            return path ? (references === "folders" && parent(path)) || path : canonical(input);
          }));
          for (const prefix of prefixes) await this.reconcile(false, prefix, signal);
        }
      }
      signal?.throwIfAborted();
      return body();
    });
    this.tail = next.catch(() => {});
    return next;
  }
  async state() { return (await this.harness.snapshot(ProfileFileState, context)) ?? { initialized: false, files: {}, directories: [], deletedConversations: [], pending: [], pendingIndex: null }; }
  private async recover(resume = true) {
    const state = await this.state();
    if (!state.pending.length) return true;
    const result = await this.backend.apply(state.pending, resume);
    if (result?.conflict) {
      if (!this.external && !state.pending.every(operation => operation.op === "trash")) throw new FileError("invalid", "Profile file recovery requires storage preparation");
      await this.reconcile(true, "", undefined, true);
      return false;
    }
    await this.harness.commit(async tx => {
      const current = await tx.doc(ProfileFileState);
      if (current.pendingIndex) {
        applyFileChanges(current.files, current.pendingIndex.files);
        replaceDirectories(current.directories, current.pendingIndex.directories);
        const publication = current.pendingIndex.publication;
        if (publication && !current.deletedConversations.includes(publication.conversationId)) {
          await tx.appendEntry(publication.conversationId, publication.entry as EntryDraft);
        }
      }
      current.pending = []; current.pendingIndex = null;
    }, context);
    return true;
  }
  private async identifier(path: string) {
    const suffix = path.split("/").at(-1)!.split(".").slice(1).at(-1) ?? "";
    const extension = new TextEncoder().encode(suffix).length <= 32 ? suffix : "";
    return `file-${await this.backend.identifier()}${extension ? "." + extension : ""}`;
  }
  private async reconcile(clearPending = false, prefix = "", signal?: AbortSignal, reportUnavailable = false) {
    const state = await this.state();
    if (!state.initialized) return [];
    const scoped = prefix.toLowerCase();
    const snapshot = await this.backend.snapshot(Object.values(state.files).filter(file => !file.hidden && (!scoped || beneath(file.path.toLowerCase(), scoped))), prefix, { signal, reportUnavailable });
    signal?.throwIfAborted();
    const unavailable = snapshot.unavailable ?? [];
    if (clearPending && unavailable.length) {
      const pendingPaths = state.pending.flatMap(operation => operation.op === "move" ? [operation.path, operation.source] : [operation.path]);
      const problem = unavailable.find(item => pendingPaths.some(path =>
        beneath(path.toLowerCase(), item.path.toLowerCase()) || beneath(item.path.toLowerCase(), path.toLowerCase())));
      if (problem) throw new FileError(problem.code, "This Profile item must be available to recover the file operation", problem.path);
    }
    const retain = (path: string) => Boolean(scoped && !beneath(path.toLowerCase(), scoped)) ||
      unavailable.some(item => beneath(path.toLowerCase(), item.path.toLowerCase()));
    const active = (path: string) => !state.deletedConversations.some(id => beneath(path, `conversations/${id}`));
    const accepted = (path: string) => {
      try { publicDocument(path) ? documentPath(path) : workingFilePath(path); return active(path); }
      catch { return false; }
    };
    const files = Object.fromEntries(Object.entries(state.files).filter(([, file]) => file.hidden || retain(file.path)));
    const paths = new Set(Object.values(files).map(file => file.path));
    const previous = new Map(Object.values(state.files).filter(file => !file.hidden).map(file => [file.path, file]));
    for (const observed of snapshot.files.filter(file => accepted(file.path))) {
      if (paths.has(observed.path)) continue;
      const existing = previous.get(observed.path);
      const id = existing?.id ?? await this.identifier(observed.path);
      files[id] = { ...observed, id, aliases: existing?.aliases ?? [], saved: existing?.saved ?? false, owner: owner(observed.path) };
      paths.add(observed.path);
    }
    const retained = state.directories.filter(retain);
    const directories = [...new Set([...retained, ...snapshot.directories.filter(path => active(path) && (path === "conversations" || path === "skills" || accepted(path)))])].sort();
    const changes = fileChanges(state.files, files);
    const changed = clearPending || Object.keys(changes).length > 0 || JSON.stringify(directories) !== JSON.stringify(state.directories);
    if (changed) await this.harness.commit(async tx => {
      signal?.throwIfAborted();
      const current = await tx.doc(ProfileFileState);
      applyFileChanges(current.files, changes); replaceDirectories(current.directories, directories);
      if (clearPending) { current.pending = []; current.pendingIndex = null; }
    }, context);
    return unavailable;
  }
  async activatePublicFiles() {
    await this.flush(); this.external = true;
    await this.serialize(async () => {});
  }
  async flush() { await this.tail; await this.recover(); }
  async close() { await this.backend.close(); }
  async initialize() {
    await this.flush();
    const state = await this.state();
    for (const id of state.deletedConversations) {
      await (await this.harness.conversation(id as ConversationId, context))?.abort(context);
      await this.deleteConversation(id as ConversationId);
    }
    if (!(await this.state()).initialized) throw new Error("Profile files require StorageMigrator preparation");
    await this.backend.sweep();
  }
  async install(files: ProfileFileRecord[] = [], conversations: number[] = []) {
    await this.serialize(async () => {
      if ((await this.state()).initialized) return;
      for (const file of files) await this.backend.verify(file);
      const directories = new Set(["conversations", ...conversations.map(id => `conversations/${id}`)]);
      for (const file of files) {
        workingFilePath(file.path);
        for (let path = parent(file.path); path; path = parent(path)) directories.add(path);
      }
      await this.harness.commit(async tx => {
        const state = await tx.doc(ProfileFileState);
        state.files = Object.fromEntries(files.map(file => [file.id, file]));
        state.directories = [...directories];
        state.pending = [...directories].sort((a, b) => a.length - b.length).map(path => ({ op: "mkdir", path }));
        state.initialized = true;
      }, context);
      await this.recover();
    });
  }
  private async commit(files: Record<string, ProfileFileRecord>, directories: string[], operations: FileMutation[], publication?: FilePublication, check?: () => void) {
    if (Object.keys(files).length + directories.length > 10_000) throw new FileError("invalid", "Profile file entry limit reached");
    const previous = await this.state();
    const changes = fileChanges(previous.files, files);
    await this.backend.validate(operations);
    await this.harness.commit(async tx => {
      const state = await tx.doc(ProfileFileState);
      check?.();
      if (operations.length) state.pendingIndex = { files: changes, directories, ...(publication ? { publication } : {}) };
      else { applyFileChanges(state.files, changes); replaceDirectories(state.directories, directories); state.pendingIndex = null; }
      state.pending = operations;
    }, context);
    if (!(await this.recover(false))) throw new FileError("invalid", operations.every(operation => operation.op === "trash")
      ? "Native trash failed or the source changed; no permanent-delete fallback was used. Inspect the current files and storage provider."
      : "External changes interrupted the operation; inspect current files before continuing");
  }
  private resolve(state: Awaited<ReturnType<ProfileFileStore["state"]>>, input: string, reference = true) {
    const path = canonical(input), files = Object.values(state.files);
    return reference ? files.find(file => file.id === path || file.aliases?.includes(path)) : files.find(file => file.path === path);
  }
  record(input: string, reference = true) { return this.serialize(async () => this.resolve(await this.state(), input, reference), undefined, [input], reference); }
  records(inputs: string[]) {
    return this.serialize(async () => {
      const index = new Map<string, ProfileFileRecord>();
      for (const file of Object.values((await this.state()).files)) {
        index.set(file.id, file);
        for (const alias of file.aliases ?? []) if (!index.has(alias)) index.set(alias, file);
      }
      return inputs.map(input => index.get(canonical(input)));
    }, undefined, inputs, "folders");
  }
  listFiles(prefix = "") { return this.serialize(async () => Object.values((await this.state()).files).filter(file => !prefix || beneath(file.path, prefix)), undefined, [prefix]); }
  private assertActive(state: Awaited<ReturnType<ProfileFileStore["state"]>>, path: string) {
    const id = owner(path);
    if (id !== null && (!state.directories.includes(`conversations/${id}`) || state.deletedConversations.includes(id))) throw new FileError("not_found", "Conversation files unavailable", path);
  }
  private findPath(state: Awaited<ReturnType<ProfileFileStore["state"]>>, path: string) {
    return Object.values(state.files).find(file => file.path.toLowerCase() === path.toLowerCase())?.path
      ?? state.directories.find(directory => directory.toLowerCase() === path.toLowerCase());
  }
  private parents(state: Awaited<ReturnType<ProfileFileStore["state"]>>, path: string, recursive: boolean) {
    const missing: string[] = [];
    for (let current = parent(path); current; current = parent(current)) {
      const existing = this.findPath(state, current);
      if (existing && (!state.directories.includes(existing) || existing !== current)) throw new FileError("not_directory", "Parent is not an exact directory path", current);
      if (existing) break;
      if (!recursive) throw new FileError("not_found", "Parent directory not found", current);
      missing.unshift(current);
    }
    return missing;
  }
  info(input: string): Promise<FileInfo> {
    if (!canonical(input)) return Promise.resolve({ path: "/", name: "", kind: "directory", size: 0, mtimeMs: 0 });
    return this.serialize(async () => this.fileInfo(await this.state(), input), undefined, [input]);
  }
  private fileInfo(state: Awaited<ReturnType<ProfileFileStore["state"]>>, input: string): FileInfo {
    const path = canonical(input);
    const file = Object.values(state.files).find(file => !file.hidden && file.path === path);
    if (!path || state.directories.includes(path)) return { path: "/" + path, name: path.split("/").at(-1) ?? "", kind: "directory", size: 0, mtimeMs: 0 };
    if (file) return { path: "/" + path, name: path.split("/").at(-1)!, kind: "file", size: file.size, mtimeMs: file.mtime };
    throw new FileError("not_found", "File not found", input);
  }
  async list(input: string) {
    return this.serialize(async () => this.directoryEntries(await this.state(), input), undefined, [input]);
  }
  private directoryEntries(state: Awaited<ReturnType<ProfileFileStore["state"]>>, input: string) {
    const path = canonical(input), prefix = path ? path + "/" : "";
    const files = Object.values(state.files).filter(file => !file.hidden);
    if (path && !state.directories.includes(path)) {
      if (files.some(file => file.path === path)) throw new FileError("not_directory", "Not a directory", input);
      throw new FileError("not_found", "File not found", input);
    }
    const immediate = (child: string) => child.startsWith(prefix) && child !== path && !child.slice(prefix.length).includes("/");
    const directories: FileInfo[] = state.directories.filter(immediate).map(child => ({ path: "/" + child,
      name: child.split("/").at(-1)!, kind: "directory", size: 0, mtimeMs: 0 }));
    const entries: FileInfo[] = files.filter(file => immediate(file.path)).map(file => ({ path: "/" + file.path,
      name: file.path.split("/").at(-1)!, kind: "file", size: file.size, mtimeMs: file.mtime }));
    return [...directories, ...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }
  snapshot(signal?: AbortSignal, prefix = "", reportUnavailable = false) {
    return this.serialize(async () => {
      signal?.throwIfAborted();
      const unavailable = reportUnavailable && this.external ? await this.reconcile(false, prefix, signal, true) : [];
      const state = await this.state();
      const check = (path: string) => {
        signal?.throwIfAborted();
        const problem = unavailable.find(item => beneath(path.toLowerCase(), item.path.toLowerCase()));
        if (problem) throw new FileError(problem.code, problem.message, path);
      };
      return {
        unavailable,
        info: async (path: string) => {
          check(path);
          const info = this.fileInfo(state, path);
          const record = info.kind === "file" ? this.resolve(state, path, false) : undefined;
          return record ? { ...info, revision: record.sha256 } : info;
        },
        list: async (path: string) => { check(path); return this.directoryEntries(state, path); },
        record: async (path: string, reference = true) => { check(path); return this.resolve(state, path, reference); },
        read: async (path: string) => {
          check(path);
          const file = this.resolve(state, path, false);
          if (!file || file.hidden) throw new FileError("not_found", "File unavailable", path);
          this.assertActive(await this.state(), file.path);
          const bytes = await this.readWhole(file);
          signal?.throwIfAborted();
          return file.binary ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        },
      };
    }, signal, reportUnavailable ? [] : [prefix]);
  }
  private readWhole(file: ProfileFileRecord) {
    if (file.size > wholeFileBytes) throw new FileError("not_supported", "File is larger than 32 MiB and can only be read in ranges", file.path);
    return this.backend.read(file);
  }
  read(input: string, reference = false): Promise<string | Uint8Array> {
    return this.serialize(async () => {
      const file = this.resolve(await this.state(), input, reference);
      if (!file || (!reference && file.hidden)) throw new FileError("not_found", "File unavailable", input);
      this.assertActive(await this.state(), file.path);
      const bytes = await this.readWhole(file);
      return file.binary ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }, undefined, [input], reference);
  }
  readRange(input: string, offset: number, length: number) {
    return this.serialize(async () => {
      const state = await this.state(), file = this.resolve(state, input);
      if (!file || (file.owner !== null && state.deletedConversations.includes(file.owner))) throw new FileError("not_found", "File unavailable", input);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || length > 32 * 1024 * 1024 || offset > file.size || length > file.size - offset) throw new FileError("invalid", "Invalid bounded file range", input);
      return this.backend.readRange(file, offset, length);
    }, undefined, [input], true);
  }
  private async writeLocked(path: string, content: string | Uint8Array, expected?: string, publication?: (file: ProfileFileRecord) => FilePublication, check?: () => void) {
    check?.();
    const state = await this.state();
    this.assertActive(state, path);
    const existingPath = this.findPath(state, path);
    if (existingPath && (existingPath !== path || state.directories.includes(path))) throw new FileError("invalid", "Destination collides with an existing entry", path);
    const existing = Object.values(state.files).find(file => file.path === path);
    if (existing?.hidden) throw new FileError("permission_denied", "Private blobs are not editable", path);
    if (expected !== undefined && existing?.binary) throw new FileError("not_supported", "Exact edits require a text file", path);
    if (expected !== undefined && (!existing || new TextDecoder("utf-8", { fatal: true }).decode(await this.readWhole(existing)) !== expected)) throw new FileError("invalid", "File changed after reading; read again before editing", path);
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    if (bytes.length > (typeof content === "string" ? path === "MEMORY.md" ? 512 * 1024 : 200 * 1024 : 32 * 1024 * 1024)) throw new FileError("invalid", "File exceeds size limit", path);
    const directories = this.parents(state, path, true);
    if (Object.keys(state.files).length + state.directories.length + directories.length + (existing ? 0 : 1) > 10_000) throw new FileError("invalid", "Profile file entry limit reached");
    const id = existing?.id ?? await this.identifier(path);
    const staged = await this.backend.stage(bytes);
    return this.publishLocked(path, staged, typeof content !== "string", state, existing, directories, id, publication, undefined, check);
  }
  private async publishLocked(path: string, staged: FileRecord, binary: boolean, state: Awaited<ReturnType<ProfileFileStore["state"]>>, existing: ProfileFileRecord | undefined, directories: string[], id: string,
    publication?: (file: ProfileFileRecord) => FilePublication, exclusive = !existing, check?: () => void) {
    const file: ProfileFileRecord = { ...staged, id, path, aliases: existing?.aliases ?? [], binary, saved: existing?.saved ?? false, mtime: Date.now(), owner: owner(path) };
    await this.commit({ ...state.files, [id]: file }, [...state.directories, ...directories], [
      ...directories.map(path => ({ op: "mkdir" as const, path })),
      { op: "replace", path, source: staged.path, size: staged.size, sha256: staged.sha256,
        previous: existing ? { size: existing.size, sha256: existing.sha256 } : null, ...(exclusive ? { exclusive: true as const } : {}) },
    ], publication?.(file), check);
    return file;
  }
  write(input: string, content: string | Uint8Array, expected?: string, check?: () => void) {
    const path = workingFilePath(input);
    if (managed(path)) throw new FileError("permission_denied", "Conversation directories are managed", path);
    const frozen = typeof content === "string" ? content : content.slice();
    return this.serialize(() => this.writeLocked(path, frozen, expected, undefined, check), undefined, [path]);
  }
  importBinary(input: string, content: Uint8Array, publication: (file: ProfileFileRecord) => FilePublication, signal?: AbortSignal) {
    const path = workingFilePath(input);
    if (managed(path)) throw new FileError("permission_denied", "Conversation directories are managed", path);
    const frozen = content.slice();
    const split = path.lastIndexOf(".");
    const stem = split > path.lastIndexOf("/") ? path.slice(0, split) : path;
    const extension = path.slice(stem.length);
    return this.serialize(async () => {
      const state = await this.state();
      const occupied = new Set([...Object.values(state.files).map(file => file.path), ...state.directories].map(value => value.toLowerCase()));
      let candidate = path;
      for (let suffix = 2; occupied.has(candidate.toLowerCase()); suffix++) candidate = stem + "-" + suffix + extension;
      signal?.throwIfAborted();
      return this.writeLocked(candidate, frozen, undefined, publication);
    }, signal, [parent(path)]);
  }
  importConversationFiles(conversationId: ConversationId, inputs: readonly { name: string; bytes: Uint8Array }[],
    entry: (files: ProfileFileRecord[]) => Pick<EntryDraft, "kind" | "data" | "model">, signal?: AbortSignal) {
    const directory = `conversations/${conversationId}`;
    const files = inputs.map(({ name, bytes }) => {
      const path = workingFilePath(`${directory}/${name}`);
      if (parent(path) !== directory || bytes.length > wholeFileBytes) throw new FileError("invalid", "Invalid conversation file", path);
      return { path, bytes: bytes.slice() };
    });
    if (!files.length || new Set(files.map(file => file.path.toLowerCase())).size !== files.length) throw new Error("Choose distinct conversation files");
    return this.serialize(async () => {
      const state = await this.state();
      this.assertActive(state, `${directory}/file`);
      const records: ProfileFileRecord[] = [];
      const operations: FileMutation[] = [];
      for (const { path, bytes } of files) {
        signal?.throwIfAborted();
        if (this.findPath(state, path)) throw new FileError("invalid", "Conversation file already exists", path);
        const id = await this.identifier(path);
        const staged = await this.backend.stage(bytes);
        records.push({ ...staged, id, path, aliases: [], binary: true, saved: false, mtime: Date.now(), owner: conversationId });
        operations.push({ op: "replace", path, source: staged.path, size: staged.size, sha256: staged.sha256, previous: null, exclusive: true });
      }
      signal?.throwIfAborted();
      await this.commit({ ...state.files, ...Object.fromEntries(records.map(file => [file.id, file])) }, state.directories,
        operations, { conversationId, entry: JSON.parse(JSON.stringify(entry(records))) as FilePublication["entry"] });
      return records;
    }, signal, [directory]);
  }
  writeStaged(input: string, staged: FileRecord, options?: { signal?: AbortSignal; exclusive?: boolean }) {
    const path = workingFilePath(input), frozen = { ...staged };
    if (managed(path)) throw new FileError("permission_denied", "Conversation directories are managed", path);
    if (!/^(?:(?:staging|\.files)\/\.stage-|\.ox\/staging\/)[0-9a-f-]{36}$/i.test(frozen.path) || !Number.isSafeInteger(frozen.size) || frozen.size < 0 || frozen.size > storedFileBytes || !/^[a-f0-9]{64}$/.test(frozen.sha256)) throw new FileError("invalid", "Invalid staged file", path);
    return this.serialize(async () => {
      const state = await this.state();
      this.assertActive(state, path);
      const existingPath = this.findPath(state, path);
      if (existingPath && (existingPath !== path || state.directories.includes(path))) throw new FileError("invalid", "Destination collides with an existing entry", path);
      if (existingPath && options?.exclusive) throw new FileError("invalid", "Destination already exists", path);
      const existing = Object.values(state.files).find(file => file.path === path);
      if (existing?.hidden) throw new FileError("permission_denied", "Private blobs are not editable", path);
      const directories = this.parents(state, path, true);
      const id = existing?.id ?? await this.identifier(path);
      options?.signal?.throwIfAborted();
      return this.publishLocked(path, frozen, true, state, existing, directories, id, undefined, options?.exclusive);
    }, options?.signal, [path]);
  }
  writeDocument(input: string, content: string, expected?: string, check?: () => void) {
    const path = documentPath(input);
    return this.serialize(() => this.writeLocked(path, content, expected, undefined, check), undefined, [path]);
  }
  seedDocument(input: string, text: string) {
    const path = documentPath(input);
    return this.serialize(async () => {
      const file = this.resolve(await this.state(), path, false);
      if (file) {
        if (file.binary) throw new FileError("invalid", "Existing Profile document is not UTF-8 text", path);
        return { content: new TextDecoder("utf-8", { fatal: true }).decode(await this.readWhole(file)) };
      }
      await this.writeLocked(path, text);
      return { content: text };
    }, undefined, [path]);
  }
  documentBatch(writes: { path: string; text: string }[], removes: string[]) {
    const changes = writes.map(file => ({ ...file, path: documentPath(file.path) }));
    const deleted = removes.map(documentPath);
    return this.serialize(async () => {
      const state = await this.state(), files = { ...state.files }, directories = new Set(state.directories), operations: FileMutation[] = [];
      for (const path of deleted) {
        const file = Object.values(files).find(file => file.path === path);
        if (file) { delete files[file.id]; operations.push({ op: "remove", path, directory: false }); }
      }
      for (const { path, text } of changes) {
        const bytes = new TextEncoder().encode(text);
        if (bytes.length > (path === "MEMORY.md" ? 512 * 1024 : 200 * 1024)) throw new FileError("invalid", "Profile document exceeds size limit", path);
        const existing = Object.values(files).find(file => file.path === path);
        if (directories.has(path)) throw new FileError("is_directory", "Profile document is a directory", path);
        const added = this.parents({ ...state, files, directories: [...directories] }, path, true);
        for (const path of added) { directories.add(path); operations.push({ op: "mkdir", path }); }
        const staged = await this.backend.stage(bytes), id = existing?.id ?? await this.identifier(path);
        files[id] = { ...staged, id, path, binary: false, saved: false, mtime: Date.now(), owner: null };
        operations.push({ op: "replace", path, source: staged.path, size: staged.size, sha256: staged.sha256, previous: existing ? { size: existing.size, sha256: existing.sha256 } : null });
      }
      await this.commit(files, [...directories], operations);
      await this.pruneEmptySkillDirectories(deleted);
    }, undefined, [...changes.map(file => file.path), ...deleted]);
  }
  private async pruneEmptySkillDirectories(deleted: string[]) {
    const state = await this.state();
    const occupied = [...state.directories, ...Object.values(state.files).map(file => file.path)];
    const candidates = new Set<string>();
    for (const path of deleted) for (let directory = parent(path); directory.startsWith("skills/"); directory = parent(directory)) candidates.add(directory);
    const empty = new Set<string>();
    for (const directory of [...candidates].sort((a, b) => b.length - a.length)) {
      if (state.directories.includes(directory) && occupied.every(path => path === directory || empty.has(path) || !beneath(path, directory))) empty.add(directory);
    }
    if (!empty.size) return;
    try {
      await this.commit(state.files, state.directories.filter(directory => !empty.has(directory)), [...empty].map(path => ({ op: "remove" as const, path, directory: true })));
    } catch (error) {
      console.warn(`ProfileFiles.pruneEmptySkillDirectories skipped paths=${[...empty].join(",")} error=${error instanceof Error ? error.message : String(error)}`);
    }
  }
  edit(input: string, edits: { oldText: string; newText: string }[], document = false, check?: () => void) {
    const path = document ? documentPath(input) : workingFilePath(input);
    return this.serialize(async () => {
      check?.();
      const file = this.resolve(await this.state(), path, false);
      if (!file || file.hidden || file.binary) throw new FileError("invalid", "Edit requires an existing text file", path);
      const source = new TextDecoder("utf-8", { fatal: true }).decode(await this.readWhole(file));
      const ranges = edits.map(edit => {
        const start = source.indexOf(edit.oldText);
        if (!edit.oldText || start < 0 || source.indexOf(edit.oldText, start + 1) >= 0) throw new FileError("invalid", "Edit must match exactly once", path);
        return { ...edit, start, end: start + edit.oldText.length };
      }).sort((a, b) => a.start - b.start);
      if (ranges.some((range, index) => index > 0 && ranges[index - 1]!.end > range.start)) throw new FileError("invalid", "Edits overlap", path);
      let text = source;
      for (const range of ranges.reverse()) text = text.slice(0, range.start) + range.newText + text.slice(range.end);
      await this.writeLocked(path, text, source, undefined, check);
    }, undefined, [path]);
  }
  mkdir(input: string, recursive = false, check?: () => void) {
    const path = workingFilePath(input);
    if (managed(path)) throw new FileError("permission_denied", "Conversation directories are managed", path);
    return this.serialize(async () => {
      check?.();
      const state = await this.state(); this.assertActive(state, path);
      if (this.findPath(state, path)) {
        if (recursive && state.directories.includes(path)) return;
        throw new FileError("invalid", "Destination already exists", path);
      }
      const directories = [...this.parents(state, path, recursive), path];
      await this.commit(state.files, [...state.directories, ...directories], directories.map(path => ({ op: "mkdir", path })), undefined, check);
    }, undefined, [path]);
  }
  remove(input: string, directory = false, recursive = false, check?: () => void) {
    const path = workingFilePath(input);
    if (managed(path)) throw new FileError("permission_denied", "Use conversation deletion for managed directories", path);
    return this.serialize(async () => {
      check?.();
      const state = await this.state(); this.assertActive(state, path);
      if (Object.values(state.files).some(file => file.hidden && beneath(file.path, path))) throw new FileError("permission_denied", "Private blobs cannot be removed through ox.fs", path);
      const isDirectory = state.directories.includes(path);
      if (directory !== isDirectory) throw new FileError(directory ? "not_directory" : "is_directory", "Entry has the wrong type", path);
      if (!this.findPath(state, path)) throw new FileError("not_found", "File not found", path);
      if (directory && !recursive && [...state.directories, ...Object.values(state.files).map(file => file.path)].some(child => child !== path && beneath(child, path))) throw new FileError("invalid", "Directory is not empty", path);
      const files = Object.fromEntries(Object.entries(state.files).filter(([, file]) => !beneath(file.path, path)));
      await this.commit(files, state.directories.filter(directory => !beneath(directory, path)), [
        { op: "trash", path, directory, recursive },
      ], undefined, check);
    }, undefined, [path]);
  }
  discard(reference: string, conversation: number) {
    return this.serialize(async () => {
      const state = await this.state(), file = this.resolve(state, reference);
      if (!file || file.owner !== conversation || conversationRecordPath(file.path)) throw new FileError("permission_denied", "Cannot discard this conversation upload", reference);
      await this.removeLocked(state, file.path);
    }, undefined, [reference], true);
  }
  private async removeLocked(state: Awaited<ReturnType<ProfileFileStore["state"]>>, path: string) {
    const removed = Object.values(state.files).filter(file => beneath(file.path, path));
    const ids = new Set(removed.map(file => file.id));
    const directories = state.directories.filter(directory => beneath(directory, path)).sort((a, b) => b.length - a.length);
    await this.commit(Object.fromEntries(Object.entries(state.files).filter(([id]) => !ids.has(id))), state.directories.filter(directory => !beneath(directory, path)), [
      ...removed.map(file => ({ op: "remove" as const, path: file.path, directory: false })),
      ...directories.map(path => ({ op: "remove" as const, path, directory: true })),
    ]);
  }
  move(input: string, destination: string, check?: () => void) {
    const source = workingFilePath(input), target = workingFilePath(destination);
    if (managed(source) || managed(target) || beneath(target, source)) throw new FileError("invalid", "Cannot move managed directories or into the source tree", source);
    return this.serialize(async () => {
      check?.();
      const state = await this.state(); this.assertActive(state, source); this.assertActive(state, target);
      if (Object.values(state.files).some(file => file.hidden && beneath(file.path, source))) throw new FileError("permission_denied", "Private blobs cannot be moved", source);
      if (!this.findPath(state, source)) throw new FileError("not_found", "Source not found", source);
      if (this.findPath(state, target)) throw new FileError("invalid", "Destination already exists", target);
      const added = this.parents(state, target, true);
      const files = { ...state.files }, operations: FileMutation[] = added.map(path => ({ op: "mkdir", path }));
      const renamedDirectories = state.directories.filter(path => beneath(path, source)).map(path => target + path.slice(source.length));
      operations.push(...renamedDirectories.sort((a, b) => a.length - b.length).map(path => ({ op: "mkdir" as const, path })));
      for (const file of Object.values(files).filter(file => beneath(file.path, source))) {
        const path = target + file.path.slice(source.length);
        operations.push({ op: "move", path, source: file.path, size: file.size, sha256: file.sha256 });
        delete files[file.id];
        const id = await this.identifier(path);
        const { aliases, stamp, ...metadata } = file;
        files[id] = { ...metadata, id, path, owner: owner(path) };
      }
      operations.push(...state.directories.filter(path => beneath(path, source)).sort((a, b) => b.length - a.length).map(path => ({ op: "remove" as const, path, directory: true })));
      await this.commit(files, [...state.directories.filter(path => !beneath(path, source)), ...added, ...renamedDirectories], operations, undefined, check);
    }, undefined, [source, target]);
  }
  copy(input: string, destination: string, check?: () => void) {
    const source = workingFilePath(input), target = workingFilePath(destination);
    if (managed(source) || managed(target) || beneath(target, source)) throw new FileError("invalid", "Cannot copy managed directories or into the source tree", source);
    return this.serialize(async () => {
      check?.();
      const state = await this.state(); this.assertActive(state, source); this.assertActive(state, target);
      if (this.findPath(state, target)) throw new FileError("invalid", "Destination already exists", target);
      const file = Object.values(state.files).find(file => file.path === source);
      if (file && !file.hidden) {
        const directories = this.parents(state, target, true);
        if (Object.keys(state.files).length + state.directories.length + directories.length + 1 > 10_000) throw new FileError("invalid", "Profile file entry limit reached");
        const staged = await this.backend.duplicate(file);
        return this.publishLocked(target, staged, file.binary, state, undefined, directories, await this.identifier(target), undefined, true, check);
      }
      if (!state.directories.includes(source)) throw new FileError("not_found", "Source not found", source);
      const copied = Object.values(state.files).filter(file => beneath(file.path, source));
      if (copied.some(file => file.hidden)) throw new FileError("permission_denied", "Private blobs cannot be copied", source);
      await this.backend.validateTransferSource?.(source, new Set([...state.directories, ...copied.map(file => file.path)]));
      const directories = [...this.parents(state, target, true),
        ...state.directories.filter(path => beneath(path, source)).map(path => target + path.slice(source.length)).sort((a, b) => a.length - b.length)];
      const files = { ...state.files }, operations: FileMutation[] = directories.map(path => ({ op: "mkdir", path }));
      for (const file of copied) {
        check?.();
        const path = target + file.path.slice(source.length), staged = await this.backend.duplicate(file), id = await this.identifier(path);
        files[id] = { ...staged, id, path, binary: file.binary, saved: false, mtime: Date.now(), owner: owner(path) };
        operations.push({ op: "replace", path, source: staged.path, size: staged.size, sha256: staged.sha256, previous: null, exclusive: true });
      }
      await this.commit(files, [...state.directories, ...directories], operations, undefined, check);
    }, undefined, [source, target]);
  }
  saved(input: string, saved: boolean) {
    return this.serialize(async () => {
      const state = await this.state(), file = this.resolve(state, input);
      if (!file || file.hidden) throw new FileError("not_found", "File unavailable", input);
      await this.commit({ ...state.files, [file.id]: { ...file, saved } }, state.directories, []);
    }, undefined, [input], true);
  }
  installFileIndex(files: ProfileFileRecord[]) {
    return this.serialize(async () => {
      await this.harness.commit(async tx => {
        (await tx.doc(ProfileFileState)).files = Object.fromEntries(files.map(file => [file.id, file]));
      }, context);
    });
  }
  assignArchiveOwners(owners: Map<string, number>) {
    return this.serialize(async () => {
      await this.harness.commit(async tx => {
        const state = await tx.doc(ProfileFileState);
        for (const file of Object.values(state.files)) {
          const id = owners.get(file.path);
          if (file.hidden && file.owner === null && id !== undefined) file.owner = id;
        }
      }, context);
    });
  }
  publishConversation(id: ConversationId, entries: EntryDraft[], payloads: ProfileFileRecord[], newest: number | null) {
    return this.serialize(async () => {
      await this.harness.commit(async tx => {
        const state = await tx.doc(ProfileFileState);
        if (state.deletedConversations.includes(id)) throw new Error("Conversation not found");
        if ((await tx.scanEntries({ conversationId: id }, 1)).items[0]?.id !== newest) throw new Error("Native conversation changed during conversion");
        for (const file of payloads) {
          const existing = Object.values(state.files).find(record => record.path === file.path || record.aliases?.includes(file.aliases![0]!));
          if (existing) { if (existing.owner !== id) existing.owner = null; }
          else state.files[file.id] = file;
        }
        const read = await tx.doc(ConversationReadState, id);
        const wasRead = newest !== null && read.lastReadEntryID !== null && read.lastReadEntryID >= newest;
        let latest = newest;
        for (const entry of entries) latest = (await tx.appendEntry(id, entry)).id;
        if (wasRead) read.lastReadEntryID = latest;
      }, context);
    }, undefined, []);
  }
  createConversation(id: ConversationId) {
    return this.serialize(async () => {
      const state = await this.state(), path = `conversations/${id}`;
      if (state.deletedConversations.includes(id)) throw new FileError("not_found", "Conversation was deleted", path);
      if (state.directories.includes(path)) return;
      const directories = ["conversations", path].filter(path => !state.directories.includes(path));
      await this.commit(state.files, [...state.directories, ...directories], directories.map(path => ({ op: "mkdir", path })));
    }, undefined, [`conversations/${id}`]);
  }
  deleteConversation(id: ConversationId) {
    return this.serialize(async () => {
      await this.harness.commit(async tx => {
        const state = await tx.doc(ProfileFileState);
        if (!state.deletedConversations.includes(id)) state.deletedConversations.push(id);
      }, context);
      await this.purgeConversation(id);
    }, undefined, [`conversations/${id}`]);
  }
  private async purgeConversation(id: number) {
    const path = `conversations/${id}`, state = await this.state();
    const observed = await this.backend.snapshot([], path);
    const tracked = Object.values(state.files).filter(file => beneath(file.path, path) || file.owner === id);
    const ids = new Set(tracked.map(file => file.id));
    const files = [...new Set([...tracked.map(file => file.path), ...observed.files.map(file => file.path).filter(file => beneath(file, path))])];
    const directories = [...new Set([...state.directories, ...observed.directories].filter(directory => beneath(directory, path)))].sort((a, b) => b.length - a.length);
    if (!files.length && !directories.length) return;
    await this.commit(Object.fromEntries(Object.entries(state.files).filter(([id]) => !ids.has(id))), state.directories.filter(directory => !beneath(directory, path)), [
      ...files.map(file => ({ op: "remove" as const, path: file, directory: false })),
      ...directories.map(directory => ({ op: "remove" as const, path: directory, directory: true })),
    ]);
  }
}
