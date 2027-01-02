import { open, readdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { MAXIMUM_SKILL_BYTES, MAXIMUM_SKILL_FILES, isSkillResourcePath, parseSkill } from "@openox/protocol/skills";
import { confined, exists, isUserFileName, profilePath } from "../../Storage/StorageRoot";

export function sameRepositoryPath(left: string, right: string) {
  const sameCase = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  return sameCase(left) === sameCase(right);
}

export async function readRepositoryFile(root: string, path: string, maximum: number) {
  if (!(await exists(root))?.isDirectory()) throw new Error("The repository folder is unavailable.");
  const file = await confined(await realpath(root), path);
  const before = await exists(file);
  if (!before?.isFile() || before.nlink !== 1 || before.size > maximum || !sameRepositoryPath(await realpath(file), resolve(file))) {
    throw new Error("The repository file is unavailable or is too large.");
  }
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size > maximum) {
      throw new Error("The repository file changed while opening it.");
    }
    const data = Buffer.alloc(stat.size);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await handle.read(data, length, data.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await handle.stat();
    if (length !== data.length || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs || stat.size !== after.size) {
      throw new Error("The repository file changed while reading it.");
    }
    return data;
  } finally { await handle.close(); }
}

export async function repositoryFiles(root: string, path: string, totalLimit: number, hidden: boolean | "recovery" = false, check?: () => void) {
  check?.();
  if (!(await exists(root))?.isDirectory()) throw new Error("The repository folder is unavailable.");
  const canonicalRoot = await realpath(root);
  const files = new Map<string, Buffer>();
  const names = new Set<string>();
  let total = 0;
  async function readTree(prefix: string) {
    check?.();
    const folder = await confined(canonicalRoot, prefix);
    if (!sameRepositoryPath(await realpath(folder), resolve(folder))) throw new Error("The repository folder changed.");
    for (const item of await readdir(folder, { withFileTypes: true })) {
      check?.();
      if (!hidden && item.name.startsWith(".")) continue;
      if (hidden === "recovery" && (!isUserFileName(item.name) || item.name.toLowerCase() === ".git" ||
        !prefix && /^\.(?:new|previous)-[a-f0-9-]{36}$/i.test(item.name))) continue;
      const name = prefix ? prefix + "/" + item.name : item.name;
      const caseFolded = name.toLowerCase();
      if (profilePath(name) !== name || names.has(caseFolded) || item.name === ".git") throw new Error("The repository contains an invalid source path.");
      names.add(caseFolded);
      if (item.isDirectory()) await readTree(name);
      else {
        if (!item.isFile()) throw new Error("The repository contains a linked or unsupported source file.");
        const bytes = await readRepositoryFile(canonicalRoot, name, totalLimit - total);
        total += bytes.length;
        files.set(name, bytes);
      }
    }
  }
  await readTree(path);
  check?.();
  return files;
}

export async function repositorySkill(root: string, name: string, check?: () => void) {
  const path = "skills/" + name;
  const files = await repositoryFiles(root, path, MAXIMUM_SKILL_BYTES, true, check);
  if (files.size > MAXIMUM_SKILL_FILES) throw new Error("The repository skill has too many files.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text: string | undefined;
  for (const [file, data] of files) {
    const relative = file.slice(path.length + 1);
    if (relative === "SKILL.md") text = decoder.decode(data);
    else {
      if (!isSkillResourcePath(relative)) throw new Error("Invalid repository skill resource.");
      decoder.decode(data);
    }
  }
  if (!text) throw new Error("Missing repository skill " + name + ".");
  return { text, skill: parseSkill(text, name), files };
}
