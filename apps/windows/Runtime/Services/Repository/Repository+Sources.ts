import { repositoryServiceIdentity, repositoryServicePath, type RepositoryPackage } from "@openox/protocol/repository";
import { readdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Log, errorText } from "../../../Diagnostics/Logging";
import type { RepositoryInfo } from "../../../Windows/Shared/contracts";
import { confined, exists, jsonWrite, bytesHash } from "../../Storage/StorageRoot";
import { SkillFiles, type SkillSource } from "../../Skills/SkillFiles";
import type { RepositoryRecord } from "./MountedRepositoryStore";
import type { Repository } from "./Repository";
import { repositoryFiles, repositorySkill, sameRepositoryPath } from "./Repository+Validation";

function serviceIdentity(id: string) {
  return id.startsWith("ios:") ? id : repositoryServiceIdentity(id);
}

function repositoryManifest(repository: Repository, repo: RepositoryRecord) {
  return repo.id === "local" ? repository.localPackage() : repository.package(repo.folder, repo.id === "bundled" ? "built-in" : "external");
}

export async function installedRepositories(repository: Repository) {
  const [legacy, config] = await Promise.all([repository.mounted.records(), repository.configuration()]);
  const installed: RepositoryRecord[] = [];
  for (const repo of config.repositories ?? []) {
    if (!repo.origin) continue;
    const name = repo.directoryName ?? repo.id;
    if (!name || /[/\\]/.test(name) || name.startsWith(".")) continue;
    try {
      const folder = await confined(repository.folder, "repositories/" + name);
      const manifest = await repository.package(folder);
      installed.push({ id: repo.id, name: manifest?.name ?? name, folder, origin: repo.origin, commit: repo.commit, enabled: repo.isEnabled });
    } catch { repository.log("repository.invalidManifest", { repository: repo.id }); }
  }
  return [...legacy.filter(repo => !installed.some(item => item.id === repo.id || repo.origin && item.origin === repo.origin)), ...installed];
}

export async function repositorySources(repository: Repository, includeSnapshots = false) {
  const config = await repository.configuration();
  const repositories = (await installedRepositories(repository)).filter(repo => repo.id !== "builtin");
  if (includeSnapshots) {
    const root = await confined(repository.folder, "repositories");
    if ((await exists(root))?.isDirectory()) for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || /^local$/i.test(entry.name) || entry.name.startsWith(".") ||
        repositories.some(repo => repo.id === entry.name)) continue;
      try {
        const folder = await confined(root, entry.name);
        if (repositories.some(repo => sameRepositoryPath(repo.folder, folder))) continue;
        const manifest = await repository.package(folder);
        if (manifest) repositories.push({ id: entry.name, name: manifest.name, folder });
      } catch (error) { Log.service.warning(`Repository.discover skipped folder=${entry.name} error=${errorText(error)}`); }
    }
  }
  return { config, repositories: [
    { id: "bundled", name: "Built-in", folder: repository.root, enabled: config.bundledEnabled !== false } as RepositoryRecord,
    { id: "local", name: "Local", folder: repository.local, enabled: config.localEnabled !== false } as RepositoryRecord,
    ...repositories,
  ] };
}

export async function repositoryList(repository: Repository, syncing: () => boolean) {
  const { config, repositories } = await repositorySources(repository);
  const rows = [];
  for (const repo of repositories.slice(0, 50)) {
    const enabled = repo.enabled !== false;
    const disabledServices = config.disabledServices?.[repo.id] ?? [];
    let manifest: RepositoryPackage | undefined;
    try {
      await repository.requireGrant(repo);
      manifest = await repositoryManifest(repository, repo);
    } catch (error) { Log.service.warning(`Repository.list failed repository=${repo.id} error=${errorText(error)}`); }
    rows.push({ id: repo.id, name: manifest?.name ?? repo.name, path: "repositories/" + repo.id,
      provenance: repo.id === "local" || repo.id === "bundled" ? repo.id : repo.origin ? "remote" : "mounted",
      enabled, state: manifest ? "ready" : "failed", serviceCount: manifest?.services.filter(id => !disabledServices.includes(serviceIdentity(id))).length ?? 0,
      skillCount: manifest?.skills.length ?? 0, disabledServices });
  }
  return { status: syncing() ? "syncing" : "ready", repositories: rows, truncated: repositories.length > rows.length };
}

export async function repositoryDetails(repository: Repository, id: string, names: (id: string) => string | undefined): Promise<RepositoryInfo> {
  const { config, repositories } = await repositorySources(repository);
  const repo = repositories.find(item => item.id === id);
  if (!repo) throw new Error("The repository is unavailable.");
  let manifest: RepositoryPackage | undefined;
  let error: string | undefined;
  try {
    await repository.requireGrant(repo);
    manifest = await repositoryManifest(repository, repo);
    if (!manifest) error = "The repository manifest is unavailable.";
  } catch (failure) { error = errorText(failure); }
  const disabled = config.disabledServices?.[id] ?? [];
  const services = (manifest?.services ?? []).map(service => {
    const identity = serviceIdentity(service);
    const runtime = service.replace(/^ios:/, "device:");
    return { id: identity, runtime, name: names(runtime) ?? identity, enabled: !disabled.includes(identity) };
  });
  const provenance = id === "local" || id === "bundled" ? id : repo.origin ? "remote" as const : "mounted" as const;
  const synced = provenance === "remote" ? (await exists(repo.folder))?.mtimeMs : undefined;
  return { name: manifest?.name ?? repo.name, path: "repositories/" + id, provenance, origin: repo.origin, commit: repo.commit, synced,
    error: id === "local" ? undefined : error, services, skills: manifest?.skills ?? [] };
}

async function skillRepositories(repository: Repository) {
  return (await repositorySources(repository)).repositories.filter(repo => repo.id !== "bundled" && repo.enabled !== false);
}

export async function repositorySkills(repository: Repository) {
  const skills: SkillSource[] = [];
  for (const repo of await skillRepositories(repository)) {
    try {
      await repository.requireGrant(repo);
      const manifest = await repositoryManifest(repository, repo);
      const owner = { id: "repository:" + repo.id, name: manifest?.name ?? repo.name, writable: repo.id === "local" };
      for (const name of manifest?.skills ?? []) {
        try {
          const { files } = await repositorySkill(repo.folder, name);
          await repository.requireGrant(repo);
          const prefix = `skills/${name}/`;
          skills.push(SkillFiles.load(name, new Map([...files].map(([path, data]) => [path.slice(prefix.length), data.toString("utf8")])), owner));
        } catch (error) { Log.service.warning(`Repository.skill unavailable repository=${repo.id} skill=${name} error=${errorText(error)}`); }
      }
    } catch (error) { Log.service.warning(`Repository.skills unavailable repository=${repo.id} error=${errorText(error)}`); }
  }
  return skills;
}

export function setRepositoryEnabled(repository: Repository, id: string, enabled: boolean, service?: string, check?: () => void) {
  return repository.exclusive(async () => {
    check?.();
    const { config, repositories } = await repositorySources(repository);
    const repo = repositories.find(item => item.id === id);
    if (!repo) throw new Error("Choose an existing repository.");
    await repository.requireGrant(repo);
    const manifest = await repositoryManifest(repository, repo);
    if (!manifest) throw new Error("The repository manifest is unavailable.");
    const next = structuredClone(config);
    const legacy = await repository.mounted.records();
    let changed: boolean;
    if (service) {
      if (!manifest.services.some(item => serviceIdentity(item) === service)) {
        throw new Error("Select an exact service identity from this repository.");
      }
      const disabled = new Set(next.disabledServices?.[id] ?? []);
      changed = disabled.has(service) === enabled;
      if (enabled) disabled.delete(service);
      else disabled.add(service);
      next.disabledServices = { ...next.disabledServices, [id]: [...disabled].sort() };
    } else {
      changed = (repo.enabled !== false) !== enabled;
      if (id === "local") next.localEnabled = enabled;
      else if (id === "bundled") next.bundledEnabled = enabled;
      else if (next.repositories?.some(item => item.id === id)) next.repositories = next.repositories.map(item => item.id === id ? { ...item, isEnabled: enabled } : item);
      else if (changed) {
        await repository.mounted.save(legacy.map(item => item.id === id ? { ...item, enabled } : item), check);
      }
    }
    if (changed) {
      if (!isDeepStrictEqual(next, config)) await jsonWrite(await repository.configurationPath(), next, check);
      await repository.reload();
    }
    const disabled = next.disabledServices?.[id] ?? [];
    const serviceCount = manifest.services.filter(item => !disabled.includes(serviceIdentity(item))).length;
    return { id, ...(service ? { service } : {}), enabled, changed, serviceCount, skillCount: manifest.skills.length };
  });
}

export async function repositoryConflicts(repository: Repository, service?: string, compare?: boolean) {
  if (compare && !service) throw new Error("Choose an exact service identity to compare.");
  const { repositories } = await repositorySources(repository);
  const rows = [...repository.serviceCandidates].filter(([id, candidates]) => candidates.length > 1 && (!service || id === service));
  const conflicts = rows.slice(0, 100).map(([id, candidates]) => ({
    service: id,
    selectedRepository: candidates.find(candidate => repository.current(candidate.view.id) === candidate)?.repositoryID ?? null,
    candidates: candidates.map(candidate => ({
      repository: candidate.repositoryID, name: repositories.find(repo => repo.id === candidate.repositoryID)?.name ?? candidate.repositoryID,
      path: "repositories/" + candidate.repositoryID + "/" + repositoryServicePath(candidate.view.id.replace(/^device:/, "ios:")),
    })),
  }));
  if (!compare) return { conflicts, truncated: rows.length > conflicts.length };
  const candidates = rows[0]?.[1];
  if (!candidates) throw new Error("This service does not have multiple available sources.");
  const sources: { repository: string; files: { path: string; bytes: number; sha256: string }[] }[] = [];
  for (const candidate of candidates) {
    await repository.requireAccess(candidate);
    const root = dirname(candidate.path!);
    const prefix = basename(candidate.path!);
    const files = [...await repositoryFiles(root, prefix, 4_000_000, true)].map(([path, data]) =>
      ({ path: path.slice(prefix.length + 1), bytes: data.length, sha256: bytesHash(data) }));
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    await repository.requireAccess(candidate);
    sources.push({ repository: candidate.repositoryID, files });
  }
  return { conflicts, truncated: false, comparison: { identical: sources.every(source => isDeepStrictEqual(source.files, sources[0]?.files)), candidates: sources } };
}

export function resolveRepositoryConflict(repository: Repository, service: string, repositoryID: string, attached: ReadonlySet<string>, check?: () => void) {
  return repository.exclusive(async () => {
    check?.();
    const candidates = repository.serviceCandidates.get(service);
    const selected = candidates?.find(candidate => candidate.repositoryID === repositoryID);
    if (!selected || !candidates || candidates.length < 2) throw new Error("Choose an available source from the service conflicts.");
    await repository.requireAccess(selected);
    const current = candidates.find(candidate => repository.current(candidate.view.id) === candidate);
    if (current === selected) return { service, selectedRepository: repositoryID, reloadRequired: false };
    const config = await repository.configuration();
    await jsonWrite(await repository.configurationPath(), { ...config, resolutions: { ...config.resolutions, [service]: repositoryID } }, check);
    await repository.reload();
    return { service, selectedRepository: repositoryID, reloadRequired: candidates.some(candidate => attached.has(candidate.view.id)) };
  });
}
