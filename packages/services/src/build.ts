import { mkdir, mkdtemp, writeFile, cp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isReservedRepositorySkillName } from "@openox/protocol/skills";
import { readSkills } from "@openox/protocol/skill-files";
import {
  buildService,
  BUILTIN_REPOSITORY_ROOT,
} from "./service.ts";
import {
  loadIOSManifest,
  loadMCPManifest,
  type CatalogKind,
} from "./catalog.ts";
import {
  validateRepositoryPackage,
  qualifiedRepositoryServiceID,
  repositoryServiceIdentity,
  repositoryServiceKind,
  repositoryServicePath,
  type RepositoryPackage,
  type RepositoryService,
} from "@openox/protocol/repository";

async function contentHash(root: string): Promise<string> {
  const files: string[] = [];
  async function collect(directory: string, relative = ""): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await collect(join(directory, entry.name), path);
      else files.push(path);
    }
  }
  await collect(root);
  const hasher = new Bun.CryptoHasher("sha256");
  for (const path of files.sort()) {
    hasher.update(path);
    hasher.update(new Uint8Array([0]));
    hasher.update(await readFile(join(root, path)));
    hasher.update(new Uint8Array([0]));
  }
  return hasher.digest("hex");
}

type ArtifactOptions = {
  name?: string;
  domains?: string[];
  catalogKinds?: CatalogKind[];
  includeSystemSkills?: boolean;
};

export async function buildArtifacts(outDir: string, options: ArtifactOptions = {}): Promise<RepositoryPackage> {
  if (resolve(outDir) === BUILTIN_REPOSITORY_ROOT) throw new Error("Cannot export over the built-in repository source");
  const sourcePackage = validateRepositoryPackage(
    JSON.parse(await readFile(join(BUILTIN_REPOSITORY_ROOT, "repository.json"), "utf8")), "built-in",
  );
  if ("error" in sourcePackage) throw new Error(sourcePackage.error);
  const domains = options.domains ?? sourcePackage.services
    .filter((service) => ["web", "api"].includes(repositoryServiceKind(service)))
    .map((service) => repositoryServiceKind(service) === "api" ? service : repositoryServiceIdentity(service));
  const catalogKinds = options.catalogKinds ?? ["ios", "mcp"];
  const results = await Promise.all(domains.map(async (domain) => ({
    domain,
    service: await buildService(domain),
  })));
  const catalogResults = await Promise.all(catalogKinds.flatMap((kind) =>
    sourcePackage.services
      .filter((service) => repositoryServiceKind(service) === kind)
      .map((service) => kind === "ios" ? service : repositoryServiceIdentity(service))
      .map(async (id) => ({
      kind,
      id,
      manifest: kind === "ios" ? await loadIOSManifest(id) : await loadMCPManifest(id),
      }))
  ));
  const failures = [
    ...results.filter((result) => "error" in result.service).map(({ domain, service }) => ({
      id: domain,
      error: (service as { error: string }).error,
    })),
    ...catalogResults.filter((result) => "error" in result.manifest).map(({ kind, id, manifest }) => ({
      id: `${kind}/${id}`,
      error: (manifest as { error: string }).error,
    })),
  ];
  if (failures.length) {
    throw new Error([
      `registry build failed for ${failures.length} service${failures.length === 1 ? "" : "s"}`,
      ...failures.map(({ id, error }) => `- ${id}: ${error}`),
    ].join("\n"));
  }

  await mkdir(outDir, { recursive: true });
  const entries: RepositoryService[] = [];
  for (const { domain, service } of results) {
    if ("error" in service) throw new Error(service.error);
    const kind = domain.startsWith("api:") ? "api" : "web";
    const identity = domain.replace(/^api:/, "");
    const out = join(outDir, kind, identity);
    await mkdir(out, { recursive: true });
    await cp(join(BUILTIN_REPOSITORY_ROOT, kind, identity, "service.json"), join(out, "service.json"));
    await writeFile(join(out, "actions.js"), service.actions);
    entries.push(qualifiedRepositoryServiceID(kind, identity));
  }
  for (const { kind, id, manifest } of catalogResults) {
    if ("error" in manifest) throw new Error(manifest.error);
    const serviceID = qualifiedRepositoryServiceID(kind, id);
    const out = join(outDir, repositoryServicePath(serviceID));
    await mkdir(out, { recursive: true });
    await cp(join(BUILTIN_REPOSITORY_ROOT, repositoryServicePath(serviceID), "service.json"), join(out, "service.json"));
    entries.push(serviceID);
  }
  const services = entries.sort((a, b) => a.localeCompare(b));
  if (options.domains === undefined && options.catalogKinds === undefined
    && JSON.stringify(services) !== JSON.stringify([...sourcePackage.services].sort((a, b) => a.localeCompare(b)))) {
    throw new Error("Built-in repository.json does not match built-in service directories");
  }
  const skillSource = options.includeSystemSkills === false ? "external" : "built-in";
  const skills = sourcePackage.skills.filter(name => !isReservedRepositorySkillName(name, skillSource));
  const skillResult = readSkills(BUILTIN_REPOSITORY_ROOT, skills, skillSource);
  if (!skillResult.ok) throw new Error(skillResult.error);
  for (const skill of skillResult.skills) {
    await cp(join(BUILTIN_REPOSITORY_ROOT, "skills", skill.name), join(outDir, "skills", skill.name), { recursive: true });
  }
  const repository: RepositoryPackage = {
    version: sourcePackage.version,
    name: options.name ?? sourcePackage.name,
    contentHash: await contentHash(outDir),
    services,
    skills,
  };
  const validated = validateRepositoryPackage(repository, skillSource);
  if ("error" in validated) throw new Error(validated.error);
  await writeFile(join(outDir, "repository.json"), `${JSON.stringify(validated, null, 2)}\n`);
  return validated;
}

export async function refreshBuiltinRepository(): Promise<RepositoryPackage> {
  const temporary = await mkdtemp(join(tmpdir(), "ox-builtin-repository-"));
  try {
    const repository = await buildArtifacts(temporary);
    const manifest = join(BUILTIN_REPOSITORY_ROOT, "repository.json");
    const contents = `${JSON.stringify({ ...repository, contentHash: undefined }, null, 2)}\n`;
    if (contents !== await readFile(manifest, "utf8")) await writeFile(manifest, contents);
    return repository;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
