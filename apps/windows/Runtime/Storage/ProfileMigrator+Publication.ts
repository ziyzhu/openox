import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { confined, exists, inside } from "./StorageRoot";
import { Log } from "../../Diagnostics/Logging";

export type ProfileInventory = Record<string, string>;
export type ProfileProgress = (value: number) => void;

const skipped = (path: string) => path === ".ox/staging" || /^\.ox\/(?:state\.sqlite|logs\.jsonl)(?:[-.].+)?$/.test(path) || basename(path).startsWith(".ox-write-");

async function digest(path: string) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function transferInventory(root: string) {
  const inventory: ProfileInventory = {};
  const visit = async (folder: string): Promise<void> => {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = folder ? folder + "/" + entry.name : entry.name;
      if (skipped(path) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        inventory[path + "/"] = "directory";
        await visit(path);
      } else if (entry.isFile()) inventory[path] = await digest(join(root, path));
    }
  };
  await visit("");
  return inventory;
}

function sameInventory(first: ProfileInventory, second: ProfileInventory) {
  const paths = Object.keys(first);
  return paths.length === Object.keys(second).length && paths.every(path => first[path] === second[path]);
}

async function copyDatabase(source: string, target: string) {
  const path = await confined(source, ".ox/state.sqlite");
  if (!await exists(path)) return;
  const database = new DatabaseSync(path, { readOnly: true });
  try { await backup(database, join(target, ".ox", "state.sqlite")); }
  finally { database.close(); }
}

export async function copyProfile(folder: string, target: string, progress: ProfileProgress) {
  const source = await realpath(folder);
  if (inside(source, target)) throw new Error("Choose a location outside this Profile folder.");
  if (await exists(target)) throw new Error(`A folder named “${basename(target)}” already exists there. Choose a different location.`);
  const stage = join(dirname(target), ".ox-move-" + randomUUID());
  progress(0.02);
  try {
    const inventory = await transferInventory(source);
    const paths = Object.keys(inventory);
    await mkdir(join(stage, ".ox"), { recursive: true });
    for (const [index, path] of paths.entries()) {
      if (path.endsWith("/")) await mkdir(join(stage, path), { recursive: true });
      else await copyFile(join(source, path), join(stage, path));
      progress(0.05 + 0.8 * (index + 1) / paths.length);
    }
    await copyDatabase(source, stage);
    progress(0.9);
    if (!sameInventory(await transferInventory(source), inventory) || !sameInventory(await transferInventory(stage), inventory)) {
      throw new Error("The Profile changed while copying. The original folder has been kept.");
    }
    await rename(stage, target);
    progress(1);
    Log.app.info(`ProfileRepository.copy files=${paths.length}`);
    return inventory;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export async function removeMovedSource(folder: string, inventory: ProfileInventory, trash: (path: string) => Promise<void>) {
  if (!sameInventory(await transferInventory(folder), inventory)) throw new Error("The original folder changed after copying. Both copies have been kept.");
  await trash(folder);
}
