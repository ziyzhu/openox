import { shell } from "electron";
import { validateRepositoryPackage } from "@openox/protocol/repository";
import { constants, createWriteStream, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { atomicWrite, confined, exists, inside, isUserFileName, profilePath, fileBytes } from "../../Storage/StorageRoot";
import type { Repository } from "./Repository";
import { repositorySources } from "./Repository+Sources";
import { readRepositoryFile, sameRepositoryPath } from "./Repository+Validation";

function sameEntry(left: Stats, right: Stats) {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}

function unchanged(left: Stats, right: Stats) {
  return sameEntry(left, right) && left.nlink === right.nlink && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function requireRoot(path: string, root: Stats) {
  const current = lstatSync(path);
  if (!current.isDirectory() || !sameEntry(current, root)) throw new Error("The folder was replaced during the transfer.");
}

async function publishFile(source: string, destination: string) {
  try { linkSync(source, destination); }
  catch (error) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "EMLINK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    await copyFile(source, destination, constants.COPYFILE_EXCL);
  }
}

async function moveFile(source: string, destination: string, check: () => void) {
  const before = lstatSync(source);
  await publishFile(source, destination);
  const published = lstatSync(destination);
  try {
    check();
    const current = lstatSync(source);
    const linked = sameEntry(current, published) && current.nlink === 2;
    if (!linked && !unchanged(before, current)) throw new Error("The source changed during the transfer.");
    unlinkSync(source);
  }
  catch (error) {
    const current = lstatSync(destination, { throwIfNoEntry: false });
    if (current && unchanged(published, current)) unlinkSync(destination);
    throw error;
  }
}

export async function transferRepositoryFile(sourceRoot: string, sourcePath: string, destinationRoot: string, destinationPath: string, copy: boolean,
  authorize: () => Promise<void>, check: () => void, storage: "repository" | "mounted" = "repository", signal?: AbortSignal) {
  const publicName = storage === "mounted" ? isUserFileName : (part: string) => !part.startsWith(".");
  if (!sourcePath || !destinationPath || profilePath(sourcePath) !== sourcePath || profilePath(destinationPath) !== destinationPath ||
    [sourcePath, destinationPath].some(path => !path.split("/").every(publicName))) {
    throw new Error("Choose public source and destination paths inside a folder.");
  }
  const canonicalSource = await realpath(sourceRoot);
  const targetRoot = await realpath(destinationRoot);
  const sourceBase = lstatSync(canonicalSource);
  const targetBase = lstatSync(targetRoot);
  const source = await confined(canonicalSource, sourcePath);
  const destination = await confined(targetRoot, destinationPath);
  if (inside(source, destination)) throw new Error("Cannot transfer a file or directory into its own path.");
  if (await exists(destination)) throw new Error("The destination already exists.");
  if (!sameRepositoryPath(await realpath(source), source)) throw new Error("The source is linked.");
  const entries = new Map<string, Stats>();
  const folded = new Set<string>();
  let bytes = 0;
  const inspect = async (relative: string): Promise<void> => {
    check();
    const path = join(source, relative);
    const stat = await lstat(path);
    const entry = relative.toLowerCase();
    if (relative && (profilePath(relative) !== relative || !relative.split("/").every(publicName)) || folded.has(entry) ||
      !stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) throw new Error("The source contains private files, linked entries, or conflicting names.");
    if (stat.isFile()) bytes += stat.size;
    if (storage === "repository" && (entries.size >= 1_001 || bytes > 200 * 1024)) throw new Error("The source exceeds the repository transfer limits.");
    entries.set(relative, stat);
    folded.add(entry);
    if (stat.isDirectory()) for (const name of await readdir(path)) await inspect(relative ? relative + "/" + name : name);
  };
  await inspect("");
  const initial = entries.get("")!;
  const staged = copy ? await mkdtemp(join(targetRoot, ".ox-transfer-")) : undefined;
  const stagingEntry = staged ? lstatSync(staged) : undefined;
  try {
    const payload = staged ? join(staged, "source") : source;
    if (staged) for (const [relative, stat] of entries) {
      check();
      const target = join(payload, relative);
      if (stat.isDirectory()) {
        await mkdir(target);
      } else {
        const input = await open(await confined(canonicalSource, relative ? sourcePath + "/" + relative : sourcePath),
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          if (!unchanged(stat, await input.stat())) throw new Error("The source changed during the transfer.");
          await pipeline(input.createReadStream({ autoClose: false }), createWriteStream(target, { flags: "wx", mode: stat.mode }), { signal });
          if (!unchanged(stat, await input.stat())) throw new Error("The source changed during the transfer.");
        } finally { await input.close(); }
      }
    }
    await authorize();
    const currentTarget = await confined(targetRoot, destinationPath);
    const currentSource = await confined(canonicalSource, sourcePath);
    for (const [relative, expected] of entries) {
      check();
      if (!unchanged(expected, await lstat(join(currentSource, relative)))) throw new Error("The source changed during the transfer.");
    }
    check();
    requireRoot(canonicalSource, sourceBase);
    requireRoot(targetRoot, targetBase);
    if (staged) requireRoot(staged, stagingEntry!);
    if (!sameRepositoryPath(realpathSync(currentSource), currentSource)) throw new Error("The source became linked.");
    if (!unchanged(initial, lstatSync(currentSource))) throw new Error("The source changed during the transfer.");
    if (lstatSync(currentTarget, { throwIfNoEntry: false })) throw new Error("The destination already exists.");
    const parent = dirname(currentTarget);
    mkdirSync(parent, { recursive: true });
    if (!sameRepositoryPath(realpathSync(parent), parent)) throw new Error("The destination parent became linked.");
    if (initial.isDirectory()) renameSync(payload, currentTarget);
    else if (copy) await publishFile(payload, currentTarget);
    else await moveFile(payload, currentTarget, check);
    const stat = lstatSync(currentTarget);
    return { type: stat.isDirectory() ? "directory" as const : "file" as const, size: stat.isDirectory() ? null : stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
  } finally {
    if (staged && stagingEntry) {
      const current = lstatSync(staged, { throwIfNoEntry: false });
      if (current && sameEntry(current, stagingEntry)) await rm(staged, { recursive: true, force: true });
    }
  }
}

export async function repositoryListFiles(repository: Repository, path: string, includeSize = false) {
  const { repositories } = await repositorySources(repository, true);
  const [prefix, id, ...parts] = profilePath(path).split("/");
  if (prefix !== "repositories" || parts.some(part => part.startsWith("."))) throw new Error("Invalid repository path.");
  if (!id) return repositories.map(repo => ({ name: repo.id, kind: "directory" as const, size: 0 }));
  const repo = repositories.find(item => item.id === id);
  if (!repo) throw new Error("The repository is unavailable.");
  await repository.requireGrant(repo);
  const folder = await confined(repo.folder, parts.join("/"));
  if (id === "local" && !await exists(folder) && !parts.length) return [];
  const entries = await Promise.all((await readdir(folder, { withFileTypes: true })).map(async entry => {
    if (entry.name.startsWith(".") || !entry.isDirectory() && !entry.isFile()) return;
    if (entry.isDirectory() || !includeSize) return { name: entry.name, kind: entry.isDirectory() ? "directory" as const : "file" as const, size: 0 };
    const file = await exists(join(folder, entry.name));
    if (file?.isFile() && file.nlink === 1) return { name: entry.name, kind: "file" as const, size: file.size };
  }));
  await repository.requireGrant(repo);
  return entries.filter(entry => entry !== undefined);
}

async function repositoryFile(repository: Repository, path: string) {
  const [prefix, id, ...parts] = profilePath(path).split("/");
  if (prefix !== "repositories" || !id || !parts.length || parts.some(part => part.startsWith("."))) throw new Error("Invalid repository path.");
  const { repositories } = await repositorySources(repository, true);
  const repo = repositories.find(item => item.id === id);
  if (!repo) throw new Error("The repository is unavailable.");
  await repository.requireGrant(repo);
  return { repo, relative: parts.join("/") };
}

async function writableFile(repository: Repository, path: string) {
  const { repo, relative } = await repositoryFile(repository, path);
  if (repo.id !== "local" || repo.enabled === false) throw new Error("Only the enabled Local repository is writable.");
  return relative;
}

export async function repositoryReadFile(repository: Repository, path: string, maximum = fileBytes) {
  const { repo, relative } = await repositoryFile(repository, path);
  const bytes = await readRepositoryFile(repo.folder, relative, maximum);
  await repository.requireGrant(repo);
  return bytes;
}

export async function repositoryStat(repository: Repository, path: string) {
  const location = profilePath(path);
  if (location.split("/").length <= 2) {
    await repositoryListFiles(repository, location);
    return { type: "directory" as const, size: null, mtimeMs: null };
  }
  const { repo, relative } = await repositoryFile(repository, location);
  const item = await exists(await confined(repo.folder, relative));
  await repository.requireGrant(repo);
  if (!item?.isDirectory() && (!item?.isFile() || item.nlink !== 1)) throw new Error("Repository item not found.");
  return { type: item.isDirectory() ? "directory" as const : "file" as const,
    size: item.isDirectory() ? null : item.size, mtimeMs: Math.trunc(item.mtimeMs),
    revision: [item.dev, item.ino, item.ctimeMs, item.mtimeMs].join(":") };
}

export function repositoryWriteFile(repository: Repository, path: string, value: Uint8Array | string | ((prior: Buffer) => string), check?: () => void) {
  return repository.exclusive(async () => {
    check?.();
    const relative = await writableFile(repository, path);
    const target = await confined(repository.local, relative);
    const before = await exists(target);
    const bytes = typeof value === "function" ? value(await readRepositoryFile(repository.local, relative, fileBytes)) : value;
    if (Buffer.byteLength(bytes) > fileBytes) throw new Error("The repository file is too large.");
    if (relative === "repository.json") {
      const data = Buffer.from(bytes).toString("utf8");
      if (Buffer.byteLength(data) > 512_000) throw new Error("The Local repository manifest is too large.");
      const validated = validateRepositoryPackage(JSON.parse(data), "external");
      if ("error" in validated || validated.services.some(id => id.startsWith("ios:"))) throw new Error("Invalid Local repository manifest.");
    }
    const current = await exists(target);
    if (before?.ino !== current?.ino || before?.dev !== current?.dev || before?.mtimeMs !== current?.mtimeMs) {
      throw new Error("The repository file changed. Open the current version and retry.");
    }
    await atomicWrite(target, bytes, check);
    await repository.reload();
  });
}

export function repositoryEditFile(repository: Repository, path: string, edits: { oldText: string; newText: string }[], check?: () => void) {
  return repositoryWriteFile(repository, path, prior => {
    let text = new TextDecoder("utf-8", { fatal: true }).decode(prior);
    if (text.includes("\0")) throw new Error("The repository file is not text.");
    for (const edit of edits) {
      const start = text.indexOf(edit.oldText);
      if (!edit.oldText || start < 0 || text.indexOf(edit.oldText, start + 1) >= 0) throw new Error("Each edit must match one exact occurrence.");
      text = text.slice(0, start) + edit.newText + text.slice(start + edit.oldText.length);
    }
    return text;
  }, check);
}

export function repositoryCreateDirectory(repository: Repository, path: string, recursive: boolean, check: () => void) {
  return repository.exclusive(async () => {
    const relative = await writableFile(repository, path);
    if (relative.toLowerCase() === "repository.json") throw new Error("The repository manifest is a file.");
    const root = await confined(repository.folder, "repositories/Local");
    const target = await confined(root, relative);
    check();
    mkdirSync(root, { recursive: true });
    mkdirSync(target, { recursive });
    return (await exists(target))?.mtimeMs ?? 0;
  });
}

export function repositoryTransferFile(repository: Repository, from: string, to: string, copy: boolean, check: () => void, signal?: AbortSignal) {
  return repository.exclusive(async () => {
    const destination = await writableFile(repository, to);
    if (destination.toLowerCase() === "repository.json") throw new Error("The repository manifest cannot be replaced by a transfer.");
    const source = await repositoryFile(repository, from);
    if (!copy && (source.repo.id !== "local" || source.relative.split("/").length <= 2)) {
      throw new Error("Service and repository roots cannot be moved.");
    }
    const root = await confined(repository.folder, "repositories/Local");
    check();
    mkdirSync(root, { recursive: true });
    const result = await transferRepositoryFile(source.repo.folder, source.relative, root, destination, copy,
      () => repository.requireGrant(source.repo), check, "repository", signal);
    await repository.reload();
    return result;
  });
}

export function repositoryRemoveFile(repository: Repository, path: string, recursive = false, check?: () => void) {
  return repository.exclusive(async () => {
    const relative = await writableFile(repository, path);
    if (relative.toLowerCase() === "repository.json" || /^(?:web|api|mcp|ios)(?:\/[^/]+)?$/i.test(relative)) throw new Error("Use the service settings to remove a service.");
    const root = await confined(repository.folder, "repositories/Local");
    const target = await confined(root, relative);
    const entry = await exists(target);
    if (!entry?.isDirectory() && (!entry?.isFile() || entry.nlink !== 1)) throw new Error("The item is not an ordinary file or directory.");
    if (entry.isDirectory() && !recursive && (await readdir(target)).length) throw new Error("The directory is not empty. Set recursive to trash its contents.");
    check?.();
    await shell.trashItem(target);
    await repository.reload();
  });
}
