import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskFiles, exists, isUserFileName, newID } from "../Storage/StorageRoot";
import { Log, errorText } from "../../Diagnostics/Logging";
import { DurableAgentHost } from "./DurableAgentHost";
import { DurableFileStore } from "./DurableFileStore";
import { DurableRuntime, type JSONObject } from "./DurableRuntime";

export type ConversationReference = { profileID: string; conversationID: number };
export type Session = { runtime: DurableRuntime; host: DurableAgentHost; profileID: string; root: string; temporary: boolean };
export type FileRecord = { path: string; size: number; sha256: string; id: string; binary: boolean; saved: boolean; mtime: number; reference: string };

const fileName = (value: string) => {
  const name = value.trim();
  if (!name || name.length > 255 || /[\\/:*?"<>|\x00-\x1f]|[. ]$|^\.{1,2}$/.test(name) || !isUserFileName(name)) throw new Error("Enter a valid file name");
  return name;
};

export class ProfileFiles {
  constructor(private readonly runtime: DurableRuntime) {}

  async read(path: string): Promise<string | Uint8Array> {
    const result = await this.runtime.command<{ content?: string; base64?: string }>({ action: "fileRead", path });
    if (typeof result.content === "string") return result.content;
    if (typeof result.base64 === "string") return Buffer.from(result.base64, "base64");
    throw new Error("File unavailable");
  }

  async text(path: string) {
    const content = await this.read(path).catch(error => {
      if (/not found|unavailable|ENOENT/i.test(errorText(error))) return "";
      throw error;
    });
    return typeof content === "string" ? content : "";
  }

  async bytes(path: string) {
    const record = await this.record(path);
    if (!record) throw Object.assign(new Error("File not found"), { code: "not_found" });
    return this.runtime.readFile(record);
  }

  async write(path: string, content: string | Uint8Array) {
    if (typeof content === "string") return this.runtime.command<JSONObject>({ action: "fileWrite", path, text: content });
    return this.runtime.writeFile(content, path);
  }

  batch(writes: ReadonlyMap<string, string>, removes: string[]) {
    return this.runtime.command({ action: "fileBatch", writes: [...writes].map(([path, text]) => ({ path, text })), removes });
  }

  async remove(path: string) {
    const record = await this.record(path);
    return this.runtime.command({ action: "fileRemove", path: record?.reference ?? path });
  }

  async rename(path: string, name: string) {
    const record = await this.record(path);
    if (!record) throw Object.assign(new Error("File not found"), { code: "not_found" });
    const target = [...record.path.split("/").slice(0, -1), fileName(name)].join("/");
    if (target === record.path) return { from: record, to: record };
    await this.runtime.command({ action: "fileMove", path: record.path, prefix: target });
    const moved = await this.record(target);
    if (!moved) throw new Error("File unavailable");
    return { from: record, to: moved };
  }

  async record(path: string) {
    const result = await this.runtime.command<{ file: FileRecord | null }>({ action: "fileStat", path, byPath: true });
    return result.file ?? undefined;
  }

  async resolve(references: string[]) {
    const files: (FileRecord | null)[] = [];
    for (let offset = 0; offset < references.length; offset += 100) {
      const result = await this.runtime.command<{ files: (FileRecord | null)[] }>({ action: "fileResolve", paths: references.slice(offset, offset + 100) });
      files.push(...result.files);
    }
    return files;
  }

  async list(prefix = "") {
    const files: FileRecord[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await this.runtime.command<{ files: FileRecord[]; next?: string | null }>({ action: "fileList", prefix, limit: 200, ...cursor ? { fileCursor: cursor } : {} });
      files.push(...page.files);
      cursor = page.next;
    } while (cursor);
    return files;
  }
}
type Trash = (path: string) => Promise<void>;

const forbidden = (purpose: string) => async (method: string) => { throw new Error(`${purpose} forbids native capabilities: ${method}`); };

export const DurableProfileStore = {
  async open(root: string, profileID: string, trash: Trash): Promise<Session> {
    const state = join(root, ".ox", "state.sqlite");
    const preparing = join(root, ".ox", "preparing");
    const interrupted = await exists(preparing);
    if (interrupted) {
      Log.app.info(`StorageMigrator.fresh restarting profile=${profileID}`);
      for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(state + suffix, { force: true });
    }
    if (interrupted || !await exists(state)) {
      await mkdir(join(root, ".ox"), { recursive: true });
      await writeFile(preparing, "");
      await prepare(root, profileID, trash, true);
      await rm(preparing);
    }
    const host = new DurableAgentHost();
    const runtime = new DurableRuntime(state, new DurableFileStore(root, new DiskFiles(root, trash)), (method, params, stream, signal) => host.handle(method, params, stream, signal));
    try {
      await runtime.command({ action: "open", profileID, fileBacked: true, physicalFiles: true, publicFiles: true, conversationSearch: true });
      Log.agent.info(`PiDurable Profile opened profile=${profileID}`);
      return { runtime, host, profileID, root, temporary: false };
    } catch (error) { await runtime.dispose(); throw error; }
  },

  async temporary(): Promise<Session> {
    const profileID = newID();
    const parent = join(tmpdir(), "OpenOx", "temporary");
    await mkdir(parent, { recursive: true });
    const root = await mkdtemp(join(parent, "conversation-"));
    const trash = (path: string) => rm(path, { recursive: true, force: true });
    try {
      await prepare(root, profileID, trash, false);
      const host = new DurableAgentHost();
      const runtime = new DurableRuntime(join(root, ".ox", "state.sqlite"), new DurableFileStore(root, new DiskFiles(root, trash)),
        (method, params, stream, signal) => host.handle(method, params, stream, signal));
      await runtime.command({ action: "open", profileID, fileBacked: true, physicalFiles: true, publicFiles: true });
      Log.agent.info(`PiDurable temporary Profile opened profile=${profileID}`);
      return { runtime, host, profileID, root, temporary: true };
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  },

  async close(session: Session) {
    try { await session.runtime.command({ action: "close" }); }
    catch (error) { Log.agent.error(`PiDurable Profile close failed; native owner disposed, explicit reopen required profile=${session.profileID} error=${errorText(error)}`); }
    await session.runtime.dispose();
    if (session.temporary) await rm(session.root, { recursive: true, force: true }).catch(error => Log.agent.error(`PiDurable temporary close failed=${errorText(error)}`));
    Log.agent.info(`PiDurable Profile closed profile=${session.profileID}`);
  },

  reference(value: unknown, profileID: string): ConversationReference {
    const fields = value as JSONObject | undefined;
    if (typeof fields?.profileID !== "string" || typeof fields.conversationID !== "number" || !Number.isSafeInteger(fields.conversationID) || fields.conversationID < 0) {
      throw new Error("Pi conversation creation did not return its identity");
    }
    if (fields.profileID.toUpperCase() !== profileID.toUpperCase()) throw new Error("Pi conversation belongs to another Profile");
    return { profileID: fields.profileID, conversationID: fields.conversationID };
  },
};

async function prepare(root: string, profileID: string, trash: Trash, persistent: boolean) {
  const state = join(root, ".ox", "state.sqlite");
  await mkdir(join(root, ".ox"), { recursive: true });
  const files = () => new DurableFileStore(root, new DiskFiles(root, trash));
  const install = new DurableRuntime(state, files(), forbidden("Fresh Profile installation"));
  try {
    const draft = { format: 1, profileID, documents: [], artifacts: [], conversations: [] };
    await install.command({ action: "installProfile", draft });
  } finally { await install.dispose(); }
  const runtime = new DurableRuntime(state, files(), forbidden("Profile file preparation"));
  try {
    await runtime.command({ action: "open", profileID, physicalFiles: true, prepareFiles: true, fileBacked: true });
    const prepared = await runtime.command({ action: "filesPrepare" });
    const publicFiles = await runtime.command({ action: "publicFilesPrepare", splitStorage: persistent });
    await runtime.command({ action: "close" });
    Log.app.info(`StorageMigrator.fresh prepared profile=${profileID} files=${JSON.stringify(prepared)} publicFiles=${JSON.stringify(publicFiles)}`);
  } catch (error) {
    Log.app.error(`StorageMigrator.fresh failed profile=${profileID} error=${errorText(error)}`);
    await runtime.dispose();
    await rm(state, { force: true });
    throw error;
  } finally { await runtime.dispose(); }
}
