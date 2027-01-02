import { cp, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseSkill } from "@openox/protocol/skills";
import { atomicWrite, confined, exists, jsonWrite, readJson } from "./StorageRoot";
import { Log } from "../../Diagnostics/Logging";

export const ProfileVersions = [
  "2026-06-15", "2026-06-26", "2026-07-06", "2026-07-10", "2026-07-11", "2026-07-12-chat", "2026-07-19-artifacts",
  "2026-07-27-chat-directories", "2026-07-29-migration-repair", "2026-08-01-agent-context", "2026-08-03-skill-namespace",
  "2026-08-10-plain-skill-names", "2026-08-17-runtime", "2026-08-29-compacted-context", "2026-08-31-model-selection",
  "2026-09-18-providers", "2026-09-20-browser-functions", "2026-09-24-repository-skills", "2026-09-25-import-memory",
  "2026-09-27-outcome-skills", "2026-09-28-provider-skill", "2026-10-05-pi-durable", "2026-10-10-profile-filesystem",
  "2026-10-10-workspace-binding", "2026-10-10-profile-files", "2026-10-11-public-profile-files", "2026-10-14-portable-profile",
  "2026-10-14-visible-profile", "2026-10-14-internal-profile-state", "2026-10-15-lazy-conversations", "2026-10-20-schedules",
  "2026-10-21-response-preferences", "2026-10-22-profile-repositories", "2026-11-24-farm-skill", "2026-11-29-authenticate-skill",
] as const;

const internalState = "2026-10-14-internal-profile-state";
const responsePreferences = "2026-10-21-response-preferences";
const farmSkill = "2026-11-24-farm-skill";
const previousVoice = "## Voice\nBe warm, quietly competent, and a little dry. Sound like a capable teammate in a live conversation. Lead with the result, default to concise natural replies, and be direct about risks or disagreement. Match the user's tone and use judgment; style never overrides accuracy, safety, or the user's request.";
const textLimit = 512 * 1024;

export type ProfileVersionState = "current" | "newer" | "upgradable" | "needsApple" | "unknown";

export class ProfileMigrationError extends Error {}

export const ProfileMigrator = {
  current: ProfileVersions.at(-1)!,

  state(version: string): ProfileVersionState {
    const normalized = ["2026-07-12", "2026-07-12-ids"].includes(version) ? "2026-07-11" : version;
    const index = (ProfileVersions as readonly string[]).indexOf(normalized);
    if (index === ProfileVersions.length - 1) return "current";
    if (index >= ProfileVersions.indexOf(internalState)) return "upgradable";
    if (index >= 0) return "needsApple";
    return /^\d{4}-\d{2}-\d{2}(?:-[a-z0-9-]+)?$/.test(version) && version > ProfileMigrator.current ? "newer" : "unknown";
  },

  async migrate(folder: string, config: { id: string; version: string } & Record<string, unknown>) {
    if (ProfileMigrator.state(config.version) !== "upgradable") throw new ProfileMigrationError(`Profile version ${config.version} can’t be upgraded on Windows.`);
    const from = (ProfileVersions as readonly string[]).indexOf(config.version);
    const unfinished = await Promise.all(["state.sqlite", "payloads", "staging"].map(async name => !!await exists(await confined(folder, name))));
    if (unfinished.some(Boolean) || !(await exists(await confined(folder, ".ox/state.sqlite")))?.isFile()) {
      throw new ProfileMigrationError("an earlier update by Ox on iPhone, iPad or Mac didn’t finish. Open it there once, then open it here");
    }
    Log.app.info(`ProfileMigrator.start id=${config.id} version=${config.version}`);
    if (from < ProfileVersions.indexOf(responsePreferences)) await migrateResponsePreferences(folder);
    if (from < ProfileVersions.indexOf(farmSkill)) await migrateReservedSkill(folder, "farm");
    await migrateReservedSkill(folder, "authenticate");
    await jsonWrite(await confined(folder, ".ox/profile.json"), { ...config, version: ProfileMigrator.current });
    Log.app.info(`ProfileMigrator.done id=${config.id} version=${ProfileMigrator.current}`);
  },
};

async function readText(path: string, limit: number, label: string) {
  const stat = await exists(path);
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > limit) throw new ProfileMigrationError(`${label} is not a readable text file`);
  const bytes = await readFile(path);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { bytes, text };
}

async function migrateResponsePreferences(root: string) {
  const source = await confined(root, "SOUL.md");
  const original = await readText(source, textLimit, "Legacy voice preferences").catch(error => {
    throw error instanceof ProfileMigrationError ? error : new ProfileMigrationError("Legacy voice preferences are not UTF-8");
  });
  if (!original) return;
  const archive = await confined(root, ".ox/legacy-soul.md");
  const archived = await exists(archive);
  if (archived) {
    if (!archived.isFile() || !(await readFile(archive)).equals(original.bytes)) throw new ProfileMigrationError("Legacy voice backup differs from the source");
  } else await atomicWrite(archive, original.bytes);
  const preferences = original.text.trim();
  if (preferences && preferences !== previousVoice) {
    const destination = await confined(root, "MEMORY.md");
    const memory = (await readText(destination, textLimit, "Memory"))?.text ?? "";
    const section = "## Response preferences\n\nThe user's saved response preferences:\n\n" + preferences;
    if (!memory.includes(section)) {
      const updated = memory + (memory ? memory.endsWith("\n") ? "\n" : "\n\n" : "") + section + "\n";
      if (Buffer.byteLength(updated) > textLimit) throw new ProfileMigrationError("Memory and legacy voice preferences exceed the text limit; original files and backup are preserved");
      await atomicWrite(destination, updated);
    }
  }
  if (!(await readFile(source)).equals(original.bytes)) throw new ProfileMigrationError("Legacy voice preferences changed during migration");
  await rm(source);
}

async function migrateReservedSkill(root: string, name: string) {
  const source = await confined(root, "skills/" + name);
  const destination = await confined(root, "skills/user-" + name);
  const sourceExists = !!(await exists(source))?.isDirectory();
  const destinationExists = !!(await exists(destination))?.isDirectory();
  if (sourceExists) {
    const text = await readFile(join(source, "SKILL.md"), "utf8");
    const renamed = text.replace(/^(---\r?\n[\s\S]*?^name:\s*)(.*)$/m, (_, head: string) => head + "user-" + name);
    const skill = parseSkill(renamed, "user-" + name);
    if (destinationExists) {
      const existing = parseSkill(await readFile(join(destination, "SKILL.md"), "utf8"), "user-" + name);
      if (JSON.stringify(existing) !== JSON.stringify(skill)) throw new ProfileMigrationError(`skills/user-${name} already exists with different content`);
    } else {
      const staging = await confined(root, "skills/.ox-migration-" + randomUUID());
      try {
        await cp(source, staging, { recursive: true, errorOnExist: true, force: false });
        await atomicWrite(join(staging, "SKILL.md"), renamed);
        await rename(staging, destination);
      } finally { await rm(staging, { recursive: true, force: true }); }
    }
  }
  const selectionsFile = await confined(root, "skill-selections.json");
  const selections = await readJson<{ version: number; sources: Record<string, string> } | undefined>(selectionsFile, undefined);
  if (selections) {
    if (selections.version !== 1) throw new ProfileMigrationError("skill-selections.json has an unknown version");
    if (selections.sources?.[name] === "user" && (sourceExists || destinationExists)) {
      const current = selections.sources["user-" + name];
      if (current !== undefined && current !== "user") throw new ProfileMigrationError(`skill-selections.json already chooses user-${name}`);
      const { [name]: _removed, ...rest } = selections.sources;
      await jsonWrite(selectionsFile, { ...selections, sources: { ...rest, ["user-" + name]: "user" } });
    }
  }
  if (sourceExists) await rm(source, { recursive: true });
  Log.app.info(`ProfileMigrator.reservedSkill name=${name} renamed=${sourceExists}`);
}
