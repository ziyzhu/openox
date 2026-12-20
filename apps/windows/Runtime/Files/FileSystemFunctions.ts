import { mime } from "../Durable/DurableMessageCodec";
import { lstatSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { extname } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { shell } from "electron";
import { imageReadGuidance, mountedFileSystem, type FileMount, type ProfileRuntime } from "@openox/agent";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { JavaScriptOutputStore } from "../Conversations/JavaScriptOutputStore";
import type { Services } from "../Services/ServiceManager";
import { nestedResource } from "../Services/MCP/RemoteMCPResources";
import type { AppFiles } from "./AppFiles";
import { ImagePreparer } from "./ImageEncoding";
import { PDFPreparer } from "./PDFPreparer";
import { ServiceFiles } from "./ServiceFiles";
import { transferRepositoryFile } from "../Services/Repository/Repository+Files";
import type { SkillsMount } from "../Skills/SkillsMount";
import { OxFunctionError } from "../VM/OxFunctionError";
import type { DurableProfile, FileBackendOwner } from "../VM/VirtualMachine";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { FileError } from "@earendil-works/pi-durable/env";
import { profileMounts } from "../../../../packages/agent/src/profile/filesystem";
import type { FileRequest } from "../../../../packages/agent/src/core/filesystem";
import { atomicWrite, exists, isUserFileName, mountedFilePath, profilePath, readMountedFile, fileBytes } from "../Storage/StorageRoot";


type SearchPage = {
  diagnostics: { path: string; message: string }[]; truncated: boolean; nextCursor: string | null;
} & ({ paths: string[] } | { matches: { path: string; line: number; text: string; before: string[]; after: string[] }[] });

export function fileSearchText(input: string | Uint8Array, path: string) {
  try {
    const value = typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input);
    if (value.includes("\0")) throw new Error();
    return value;
  } catch { throw new FileError("not_supported", "This file is not UTF-8 text", path); }
}

export async function searchProfileFiles(runtime: ProfileRuntime, conversation: string, mounts: FileMount[], operation: "glob" | "grep", args: FileRequest, context: Context) {
  const base = args.path!;
  const records = operation !== "grep" || /^conversations(?:\/|$)/.test(base) ? "named" : "excluded";
  const snapshot = runtime.files.physical && !mounts.some(mount => base === mount.path || base.startsWith(mount.path + "/"))
    ? await runtime.files.snapshot(context.abortSignal, base, true) : undefined;
  const inputs = snapshot ? profileMounts(runtime.files, runtime.conversations, snapshot, records) : runtime.env.mounts;
  const searchInputs = inputs.map(mount => {
    const source = mount.source;
    if (source.kind !== "backend") return mount;
    return { ...mount, source: { ...source, backend: { ...source.backend, read: async (path: string, context: Context) => {
      try { return fileSearchText(await source.backend.read(path, context), path); }
      catch (error) {
        context.abortSignal?.throwIfAborted();
        if (error instanceof FileError) throw error;
        switch ((error as NodeJS.ErrnoException).code) {
          case "ENOENT": case "ENOTDIR": throw new FileError("not_found", "This Profile file is no longer available", path);
          case "EACCES": case "EPERM": throw new FileError("permission_denied", "This Profile file is inaccessible", path);
          default: throw new FileError("unknown", "Could not read this Profile file", path);
        }
      }
    } } } };
  });
  const env = mountedFileSystem(JSON.stringify([runtime.conversations.profileID, conversation]), [...searchInputs, ...mounts]);
  let page: SearchPage;
  try { page = await runtime.filesystem.invoke(env, operation, args, context) as SearchPage; }
  finally { await env.cleanup(BACKGROUND_CONTEXT); }
  const lines = "paths" in page ? page.paths : page.matches.flatMap(({ path, line, text, before, after }) => [
    ...before.map((text, index) => `${path}-${line - before.length + index}- ${text}`),
    `${path}:${line}: ${text}`,
    ...after.map((text, index) => `${path}-${line + index + 1}- ${text}`),
  ]);
  if (!lines.length) lines.push(operation === "glob" ? "No files found matching pattern" : "No matches found");
  const hints = [...new Set([...page.diagnostics, ...snapshot?.unavailable ?? []].map(({ path, message }) => `[${path}: ${message}]`))];
  if (page.truncated || snapshot?.unavailable.length) hints.push("[Results incomplete.]");
  if (page.nextCursor !== null) hints.push(`[Continue with cursor: ${JSON.stringify(page.nextCursor)}]`);
  return [lines.join("\n"), hints.join("\n")].filter(Boolean).join("\n\n");
}

export function downloadName(path: string) {
  const base = path.split(/[\\/]/).at(-1)?.normalize("NFC").replace(/[\\:*?"<>|\x00-\x1f]/g, "_").replace(/^[. ]+|[. ]+$/g, "") || "File";
  const suffix = extname(base);
  const extension = Buffer.byteLength(suffix) <= 24 ? suffix : "";
  const points = Array.from(base.slice(0, base.length - extension.length));
  while (Buffer.byteLength(points.join("") + extension) > 160) points.pop();
  const name = (points.join("").replace(/[. ]+$/, "") || "File") + extension;
  if (name.startsWith("~$")) return "_" + name;
  try { return profilePath(name); } catch { return "_" + name; }
}


export type FolderGrant = { name: string; folder: string };
type BackendResult = { value?: unknown; error?: { code: string; message: string } };
type ConversationFileSources = {
  outputs: JavaScriptOutputStore;
  profile: DurableProfile;
  profileID: string;
  services: Services;
  grants: () => readonly FolderGrant[];
  attached: () => Promise<ReadonlySet<string>>;
  app?: AppFiles;
  skills: SkillsMount;
};

const imageTypes: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const notFound = { error: { code: "not_found", message: "File not found" } };

export function mediaType(path: string, data: Uint8Array): { kind: "image" | "pdf" | "text" | "file"; mimeType: string } {
  const extension = extname(path).slice(1).toLowerCase();
  const image = imageTypes[extension];
  if (image) return { kind: "image", mimeType: image };
  if (extension === "pdf") return { kind: "pdf", mimeType: "application/pdf" };
  return decodedText(data) === undefined ? { kind: "file", mimeType: mime(path) } : { kind: "text", mimeType: "text/plain" };
}

function fileInfo(path: string, kind: "file" | "directory", size = 0, mtimeMs = 0) {
  return { path, name: path.split("/").at(-1) ?? path, kind, size, mtimeMs: Math.trunc(mtimeMs), cloud: null };
}

function decodedText(data: Uint8Array) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return text.includes("\0") ? undefined : text;
  } catch { return undefined; }
}

function fileChanged(path: string) {
  return new OxFunctionError("file_changed", `File changed after reading: ${path}`, "Read the file again with the read tool, then rebuild the edit from the current content.");
}

export class ConversationFiles implements FileBackendOwner {
  private readonly serviceFiles: ServiceFiles;

  constructor(private readonly sources: ConversationFileSources) {
    this.serviceFiles = new ServiceFiles(async () => sources.services.fileServices(await sources.attached()));
  }

  get hasAppFiles() { return !!this.sources.app; }

  async fileBackend(operation: string, path: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<BackendResult> {
    signal?.throwIfAborted();
    const root = path.split("/")[0];
    try {
      if (root === "services") {
        const result = await this.serviceFiles.operation(operation, path, (data, mimeType) => this.readResult(path, data, args.includeImage === true, mimeType), signal);
        signal?.throwIfAborted();
        return result;
      }
      if (root === "app" && this.sources.app) {
        const value = await this.sources.app.operation(operation, path, args, signal);
        return value === undefined ? notFound : { value };
      }
      const value = root === "tmp" ? await this.sources.outputs.operation(operation, path)
        : root === "mounts" ? await this.mounted(operation, path, args, signal)
        : root === "repositories" ? await this.repository(operation, path, args, signal)
        : root === "skills" ? await this.skill(operation, path, args)
        : await this.profileFile(operation, path, args);
      signal?.throwIfAborted();
      return value === notFound ? notFound : { value: value ?? null };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || error instanceof FileError && error.code === "not_found") return notFound;
      Log.session.warning(`bridge.fs.backend failed operation=${operation} root=${root} error=${errorText(error)}`);
      throw error;
    }
  }

  async media(path: string, signal?: AbortSignal) {
    const root = path.split("/")[0];
    let data: Uint8Array;
    let reference: string | undefined;
    if (root === "services") {
      const resource = await this.serviceFiles.read(path, signal);
      const name = path.split("/").findLast(part => part !== nestedResource) ?? path;
      const found = mediaType(name, resource.data);
      const image = /^image\/(png|jpeg|gif|webp)$/.test(resource.mimeType ?? "");
      return { ...found, ...image ? { kind: "image" as const, mimeType: resource.mimeType! } : resource.mimeType === "application/pdf" ? { kind: "pdf" as const, mimeType: resource.mimeType } : {},
        displayName: name, data: resource.data };
    }
    if (root === "app" && this.sources.app) throw new Error("App files cannot be attached; read them instead.");
    if (root === "mounts") {
      const { folder, relative } = this.grant(path);
      data = await readMountedFile(() => this.mountedPath(folder, relative), fileBytes, signal);
    } else if (root === "repositories") {
      data = await this.sources.services.repositoryReadFile(path);
    } else if (root === "skills") {
      const text = await this.sources.skills.read(path);
      if (text === undefined) throw new FileError("not_found", "File not found", path);
      data = Buffer.from(text);
    } else if (root === "tmp") {
      const output = await this.sources.outputs.operation("read", path) as { text: string };
      data = Buffer.from(output.text);
    } else {
      const record = await this.sources.profile.command<{ file?: Record<string, unknown> | null }>({ action: "fileStat", path, byPath: true });
      if (!record.file) throw new FileError("not_found", "File not found", path);
      data = await this.sources.profile.readFile(record.file);
      reference = typeof record.file.reference === "string" ? record.file.reference : undefined;
    }
    signal?.throwIfAborted();
    return { ...mediaType(path, data), displayName: path.split("/").at(-1) ?? path, data, ...reference ? { reference } : {} };
  }

  private async profileFile(operation: string, path: string, args: Record<string, unknown>) {
    if (operation !== "read") throw new Error("Unavailable filesystem backend operation");
    const conversation = /^conversations\/(\d+)\/(conversation\.json|turns\.jsonl)$/.exec(path);
    if (conversation) return this.readResult(path, Buffer.from(await this.conversationRecord(Number(conversation[1]), conversation[2]!)), false);
    const record = await this.sources.profile.command<{ file?: Record<string, unknown> | null }>({ action: "fileStat", path, byPath: true });
    if (!record.file) return notFound;
    return this.readResult(path, await this.sources.profile.readFile(record.file), args.includeImage === true);
  }

  private async skill(operation: string, path: string, args: Record<string, unknown>): Promise<unknown> {
    const { skills } = this.sources;
    const info = (entry: { path: string; kind: "file" | "directory"; size: number }) => fileInfo(entry.path, entry.kind, entry.size);
    switch (operation) {
      case "activate": {
        const name = /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1];
        if (!name) throw new Error("Invalid skill activation path");
        await skills.activate(name);
        Log.session.info(`bridge.fs.activate path=${path}`);
        return null;
      }
      case "info": {
        const entry = await skills.info(path);
        return entry ? info(entry) : notFound;
      }
      case "list": return (await skills.list(path)).map(info);
      case "read": {
        const text = await skills.read(path);
        return text === undefined ? notFound : this.readResult(path, Buffer.from(text), false);
      }
      case "write": {
        const content = typeof args.base64 === "string" ? decodedText(Buffer.from(args.base64, "base64")) : args.content;
        if (typeof content !== "string") throw new Error("Skill files must be UTF-8 text.");
        if (typeof args.expected === "string" && await skills.read(path) !== args.expected) throw fileChanged(path);
        await skills.write(path, content);
        Log.session.info(`bridge.fs.write path=${path} bytes=${Buffer.byteLength(content)}`);
        return null;
      }
      case "mkdir": await skills.mkdir(path); return null;
      case "copy": await skills.copy(path, String(args.to)); return null;
      case "rm": await skills.remove(path, args.recursive === true); return null;
      default: throw new Error(`This operation isn't supported for ${path}.`);
    }
  }

  private async conversationRecord(conversationID: number, file: string) {
    const reference = { profileID: this.sources.profileID, conversationID };
    if (file === "conversation.json") return JSON.stringify(await this.sources.profile.command({ action: "conversationMetadata", reference }));
    const lines: string[] = [];
    let historyCursor: unknown;
    do {
      const page = await this.sources.profile.command<{ items: { id: number; model?: Message[] }[]; next?: unknown }>({
        action: "conversationHistory", reference, limit: 100, ...historyCursor ? { historyCursor } : {} });
      for (const entry of page.items) for (const message of (entry.model ?? []).toReversed()) {
        if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") continue;
        const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
        const text = blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
        const calls = blocks.flatMap(block => block.type === "toolCall" ? [block.arguments] : []);
        if (text || calls.length) lines.push(JSON.stringify({ entry: entry.id, role: message.role, at: new Date(message.timestamp).toISOString(), text, ...calls.length ? { calls } : {} }));
      }
      historyCursor = page.next;
    } while (historyCursor);
    return lines.reverse().join("\n") + (lines.length ? "\n" : "");
  }

  private async readResult(path: string, data: Uint8Array, includeImage: boolean, mimeType?: string) {
    const media = mimeType && Object.values(imageTypes).includes(mimeType) ? { kind: "image", mimeType } : mediaType(path, data);
    if (media.kind === "image") {
      if (includeImage) {
        const image = ImagePreparer.prepare(data, media.mimeType);
        return { type: "image", data: Buffer.from(image.data).toString("base64"), mimeType: image.mimeType, note: `Image read from ${path}.` };
      }
      return { text: null, truncated: false, unsupported: imageReadGuidance({ path }) };
    }
    const text = media.kind === "pdf" ? await PDFPreparer.text(data) : decodedText(data);
    Log.session.info(`bridge.fs.read path=${path} text=${text?.length ?? 0} truncated=false`);
    return text === undefined
      ? { text: null, truncated: false, unsupported: "This file is not UTF-8 text or a supported image." }
      : { text, truncated: false, unsupported: null };
  }

  private grant(path: string) {
    const [, name, ...parts] = path.split("/");
    const folder = this.sources.grants().find(item => item.name === name);
    if (!folder) throw new FileError("not_found", "Mounted folder not found", path);
    return { folder, relative: parts.join("/") };
  }

  private async mountedPath(folder: FolderGrant, relative: string) {
    if (!this.sources.grants().includes(folder)) throw new Error("The folder is no longer mounted.");
    const target = await mountedFilePath(folder.folder, relative);
    if (!this.sources.grants().includes(folder)) throw new Error("The folder is no longer mounted.");
    return target;
  }

  private async mounted(operation: string, path: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (path === "mounts") {
      if (operation === "info") return fileInfo(path, "directory");
      if (operation === "list") return [...this.sources.grants()].sort((a, b) => a.name.localeCompare(b.name)).map(folder => fileInfo("mounts/" + folder.name, "directory"));
      throw new Error(`This operation isn't supported for ${path}.`);
    }
    const { folder, relative } = this.grant(path);
    if (!relative) {
      if (operation === "info") return fileInfo(path, "directory");
      if (operation !== "list") throw new Error(`This operation isn't supported for ${path}.`);
    }
    const target = await this.mountedPath(folder, relative);
    const check = () => {
      signal?.throwIfAborted();
      if (!this.sources.grants().includes(folder)) throw new Error("The folder is no longer mounted.");
    };
    const read = () => readMountedFile(() => this.mountedPath(folder, relative), fileBytes, signal);
    switch (operation) {
      case "info": {
        const info = await exists(target);
        if (info?.isDirectory()) return fileInfo(path, "directory", 0, info.mtimeMs);
        if (info?.isFile() && info.nlink === 1) return fileInfo(path, "file", info.size, info.mtimeMs);
        return notFound;
      }
      case "list": {
        const entries = await readdir(target, { withFileTypes: true });
        await this.mountedPath(folder, relative);
        return entries.filter(entry => isUserFileName(entry.name) && (entry.isDirectory() || entry.isFile()))
          .map(entry => fileInfo(path + "/" + entry.name, entry.isDirectory() ? "directory" : "file"));
      }
      case "read": return this.readResult(path, await read(), args.includeImage === true);
      case "write": {
        const data = typeof args.base64 === "string" ? Buffer.from(args.base64, "base64") : typeof args.content === "string" ? Buffer.from(args.content) : undefined;
        if (!data) throw new Error("Missing file content");
        if (data.byteLength > fileBytes) throw new Error("File exceeds size limit");
        const previous = await exists(target);
        if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new Error("The existing path is outside the folder’s ordinary files");
        if (typeof args.expected === "string" && (previous ? (await read()).toString("utf8") : undefined) !== args.expected) throw fileChanged(path);
        await atomicWrite(target, data, () => {
          check();
          const current = lstatSync(target, { throwIfNoEntry: false });
          if (current?.ino !== previous?.ino || current?.dev !== previous?.dev || current?.ctimeMs !== previous?.ctimeMs) {
            throw new Error("The mounted file changed before it could be saved.");
          }
        });
        Log.session.info(`bridge.fs.write path=${path} bytes=${data.byteLength}`);
        return null;
      }
      case "mkdir":
        check();
        await mkdir(target, { recursive: args.recursive === true });
        return null;
      case "move": case "copy": {
        const destination = this.grant(String(args.to));
        if (destination.folder !== folder) throw new Error(`Moves and copies must stay within one chosen folder: ${path}`);
        const authorize = async () => {
          await this.mountedPath(folder, relative);
          await this.mountedPath(destination.folder, destination.relative);
        };
        await authorize();
        await transferRepositoryFile(folder.folder, relative, folder.folder, destination.relative, operation === "copy", authorize, check, "mounted", signal);
        return null;
      }
      case "rm": {
        const item = await exists(target);
        if (!item?.isDirectory() && (!item?.isFile() || item.nlink !== 1)) throw new Error("The item is not an ordinary file or directory.");
        if (item.isDirectory() && args.recursive !== true && (await readdir(target)).length) throw new Error(`Directory is not empty: ${path}`);
        await this.mountedPath(folder, relative);
        check();
        await shell.trashItem(target);
        return null;
      }
      default:
        throw new Error(`This operation isn't supported for ${path}.`);
    }
  }

  private async repository(operation: string, path: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const services = this.sources.services;
    const check = () => signal?.throwIfAborted();
    switch (operation) {
      case "info": {
        if (path === "repositories") return fileInfo(path, "directory");
        const info = await services.repositoryStat(path);
        return fileInfo(path, info.type, info.size ?? 0, info.mtimeMs ?? 0);
      }
      case "list": return (await services.repositoryListFiles(path, true)).map(entry => fileInfo(path + "/" + entry.name, entry.kind, entry.size));
      case "read": return this.readResult(path, await services.repositoryReadFile(path), args.includeImage === true);
      case "write": {
        const expected = args.expected;
        const data = typeof args.base64 === "string" ? Buffer.from(args.base64, "base64") : typeof args.content === "string" ? args.content : undefined;
        if (data === undefined) throw new Error("Missing file content");
        await services.repositoryWriteFile(path, typeof expected === "string" ? prior => {
          if (prior.toString("utf8") !== expected) throw fileChanged(path);
          return String(data);
        } : data, check);
        return null;
      }
      case "mkdir": await services.repositoryCreateDirectory(path, args.recursive === true, check); return null;
      case "move": case "copy": await services.repositoryTransferFile(path, String(args.to), operation === "copy", check, signal); return null;
      case "rm": await services.repositoryRemoveFile(path, args.recursive === true, check); return null;
      default: throw new Error(`This operation isn't supported for ${path}.`);
    }
  }
}
