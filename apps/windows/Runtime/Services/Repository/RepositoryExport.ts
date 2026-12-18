import { REPOSITORY_VERSIONS, repositoryServiceIdentity, repositoryServiceKind, repositoryServicePath, type RepositoryPackage } from "@openox/protocol/repository";
import { confined, exists, profilePath, fileBytes } from "../../Storage/StorageRoot";
import { validateServiceSource } from "../ServiceManager+Validation";
import type { Repository } from "./Repository";
import { repositoryFiles, repositorySkill } from "./Repository+Validation";
import { encodePackageFiles } from "./ServicePackage";

export async function exportLocalPackage(root: string, local: RepositoryPackage, name: string, requested: string[], skills: string[],
  validateService: (id: string, files: Map<string, Buffer>) => Promise<void>, check?: () => void) {
  check?.();
  const packageName = name.trim();
  if (!packageName || packageName.startsWith(".") || profilePath(packageName + ".zip") !== packageName + ".zip" ||
    packageName.includes("/") || packageName.length > 100 || !requested.length && !skills.length) throw new Error("Choose a ZIP filename and at least one Local service or skill.");
  const services = requested.map(service => {
    const id = local.services.find(entry => entry === service || repositoryServiceIdentity(entry) === service);
    if (!id) throw new Error("Choose an existing Local service.");
    return id;
  }).sort();
  if (new Set(services).size !== services.length || skills.some(skill => !local.skills.includes(skill))) {
    throw new Error("Choose distinct Local services and existing Local skills.");
  }
  skills = [...skills].sort();
  const manifest: RepositoryPackage = { name: packageName, version: REPOSITORY_VERSIONS[0], services, skills };
  const text = JSON.stringify(manifest, null, 2) + "\n";
  const entries = new Map<string, Buffer>([["repository.json", Buffer.from(text)]]);
  let total = Buffer.byteLength(text);
  const collect = (files: Map<string, Buffer>) => {
    for (const [path, data] of files) {
      total += data.length;
      if (total > fileBytes) throw new Error("The selected repository package is too large.");
      entries.set(path, data);
    }
  };
  for (const id of services) {
    const prefix = repositoryServicePath(id);
    const files = await repositoryFiles(root, prefix, Math.min(fileBytes - total, 4_000_000), false, check);
    check?.();
    await validateService(id, new Map([...files].map(([path, data]) => [path.slice(prefix.length + 1), data])));
    check?.();
    collect(files);
  }
  for (const skill of skills) {
    collect((await repositorySkill(root, skill, check)).files);
    check?.();
  }
  const data = await encodePackageFiles(entries, fileBytes);
  check?.();
  return { filename: packageName + ".zip", name: packageName, manifest: text, services, skills, files: [...entries.keys()].sort(), data };
}

export function exportRepository(repository: Repository, name: string, requested: string[], skills: string[], check?: () => void) {
  return repository.exclusive(async () => exportLocalPackage(repository.local, await repository.localPackage(), name, requested, skills,
    async (id, files) => {
      if (repositoryServiceKind(id) === "mcp" && !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(repositoryServiceIdentity(id))) {
        throw new Error("This saved MCP ID is Windows-specific. Use Settings to back up the Local repository or create a new portable MCP definition.");
      }
      await validateServiceSource(id, files);
    }, check));
}

export function exportLocalRepository(repository: Repository, check?: () => void) {
  return repository.exclusive(async () => {
    const root = await confined(repository.folder, "repositories/Local");
    const files = await exists(root) ? await repositoryFiles(root, "", fileBytes, "recovery", check) : new Map<string, Buffer>();
    if (!files.size) {
      files.set("repository.json", Buffer.from(JSON.stringify({ name: "Local", version: REPOSITORY_VERSIONS[0], services: [], skills: [] }) + "\n"));
    }
    check?.();
    return encodePackageFiles(files, fileBytes);
  });
}
