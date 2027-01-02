import { REPOSITORY_VERSIONS, repositoryServiceIdentity, repositoryServiceKind, repositoryServicePath, validateRepositoryPackage, type RepositoryPackage } from "@openox/protocol/repository";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { confined, exists, readJson } from "../../Storage/StorageRoot";
import { credentialKey, ServiceUnavailable, type InvalidService, type ServiceCandidate, type ServiceOrigin } from "../Service";
import { decodeService } from "../ServiceManager+Decoding";
import { AppLocale } from "../../../Platform/Models/AppLocale";
import { AppRegion } from "../../../Platform/Models/AppRegion";
import { serviceText } from "./ServicePackage";
import { MountedRepositoryStore, type FolderGrant, type RepositoryRecord } from "./MountedRepositoryStore";
import { readRepositoryFile, repositoryFiles, repositorySkill } from "./Repository+Validation";
import { errorType } from "../../../Diagnostics/Logging";

export type InstalledRepository = { id: string; isEnabled: boolean; directoryName?: string; origin?: string; commit?: string };
export type RepositoryConfiguration = { formatVersion?: number; localEnabled?: boolean; bundledEnabled?: boolean; resolutions?: Record<string, string>;
  disabledServices?: Record<string, string[]>; repositories?: InstalledRepository[] };
export type RepositoryLog = (event: string, data?: object) => void;

export class Repository {
  readonly root = join(__dirname, "catalog");
  readonly local: string;
  readonly profileRoot: string;
  readonly mounted: MountedRepositoryStore;
  private catalog = new Map<string, ServiceOrigin>();
  private candidates = new Map<string, ServiceCandidate[]>();
  private invalid: InvalidService[] = [];
  private generation = 0;
  private writes = Promise.resolve<unknown>(undefined);

  constructor(readonly folder: string, grants: () => readonly FolderGrant[],
    private readonly retire: (origin: ServiceOrigin) => void, readonly log: RepositoryLog) {
    this.profileRoot = join(folder, ".ox");
    this.local = join(folder, "repositories", "Local");
    this.mounted = new MountedRepositoryStore(this.profileRoot, this.root, grants);
  }

  get revision() { return this.generation; }
  get serviceCandidates(): ReadonlyMap<string, readonly ServiceCandidate[]> { return this.candidates; }
  get invalidServices(): readonly InvalidService[] { return this.invalid; }

  origins() { return [...this.catalog.values()]; }

  current(id: string) { return this.catalog.get(id); }

  get(id: string) {
    const origin = this.catalog.get(id);
    if (!origin) throw new Error("Service is unavailable");
    return origin;
  }

  exclusive<T>(operation: () => Promise<T>) {
    const task = this.writes.then(operation);
    this.writes = task.catch(() => {});
    return task;
  }

  configurationPath() { return confined(this.folder, ".ox/service-repositories.json"); }

  async configuration() {
    return readJson<RepositoryConfiguration>(await this.configurationPath(), { formatVersion: 1 });
  }

  async package(root: string, source: "built-in" | "external" = "external") {
    const file = await exists(await confined(root, "repository.json")) ? "repository.json" : "ox.json";
    if (!await exists(await confined(root, file))) return;
    const raw: unknown = JSON.parse((await readRepositoryFile(root, file, 512_000)).toString("utf8"));
    const result = validateRepositoryPackage(raw, source);
    if ("error" in result || source === "external" && result.services.some(id => repositoryServiceKind(id) === "ios")) {
      throw new Error("Invalid OpenOx repository manifest.");
    }
    return result;
  }

  async localPackage(): Promise<RepositoryPackage> {
    await confined(this.folder, "repositories/Local");
    return await this.package(this.local) ?? { version: REPOSITORY_VERSIONS[0], name: "Local", services: [], skills: [] };
  }

  async validateContents(root: string, manifest: RepositoryPackage) {
    for (const id of manifest.services) {
      const folder = repositoryServicePath(id);
      const files = new Map([...await repositoryFiles(root, folder, 4_000_000)].map(([path, bytes]) => [path.slice(folder.length + 1), bytes]));
      const data = JSON.parse(serviceText(files, "service.json"));
      const origin = decodeService(data, repositoryServiceKind(id), repositoryServiceIdentity(id));
      if (origin?.view.id !== id) throw new Error("Invalid repository service " + id + ".");
      if (origin.manifest) serviceText(files, "actions.js");
    }
    for (const name of manifest.skills) await repositorySkill(root, name);
  }

  requireGrant(repo: RepositoryRecord) { return this.mounted.requireGrant(repo); }

  async requireAccess(origin: { mountedRepository?: RepositoryRecord }) {
    if (origin.mountedRepository) await this.mounted.requireGrant(origin.mountedRepository);
  }

  verify(id: string, expected: ServiceOrigin) {
    if (this.catalog.get(id) !== expected) throw new ServiceUnavailable("The selected service changed or is unavailable.");
    try { if (expected.mountedRepository) this.mounted.checkGrant(expected.mountedRepository); }
    catch { throw new ServiceUnavailable("Access to the service’s mounted folder is unavailable."); }
  }

  async available(id: string, expected?: ServiceOrigin) {
    const origin = this.catalog.get(id);
    if (!origin || expected && origin !== expected) throw new ServiceUnavailable("The selected service changed or is unavailable.");
    try { await this.requireAccess(origin); }
    catch { throw new ServiceUnavailable("Access to the service’s mounted folder is unavailable."); }
    this.verify(id, origin);
    return origin;
  }

  private async install(candidates: Map<string, ServiceCandidate[]>, invalid: Map<string, InvalidService[]>, root: string, repositoryID: string,
    config: RepositoryConfiguration, mountedRepository?: RepositoryRecord) {
    const source = repositoryID === "bundled" ? "built-in" : "external";
    const local = repositoryID === "local";
    const repository = await this.package(root, source);
    const loaded: [string, ServiceCandidate][] = [];
    const rejected: InvalidService[] = [];
    for (const id of repository?.services ?? []) {
      const runtimeID = id.startsWith("ios:") ? id : repositoryServiceIdentity(id);
      if (config.disabledServices?.[repositoryID]?.includes(runtimeID)) continue;
      const kind = repositoryServiceKind(id);
      let name = runtimeID;
      let readable = false;
      const reject = (validationError: string) => {
        if (readable && (kind === "web" || kind === "api")) rejected.push({ id, domain: runtimeID, kind, name, repositoryID, mountedRepository, validationError });
      };
      try {
        const path = await confined(root, repositoryServicePath(id));
        const bytes = await readRepositoryFile(path, "service.json", 512_000);
        readable = true;
        const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        const fields = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : undefined;
        if (typeof fields?.name === "string" && fields.name.trim()) name = fields.name.slice(0, 200);
        const origin = fields && decodeService(fields, kind, repositoryServiceIdentity(id), AppLocale.shared.serviceLocale(AppRegion.shared.region));
        if (!origin || origin.view.id !== id.replace(/^ios:/, "device:")) {
          reject("The service manifest is invalid or names a different service.");
          this.log("service.invalidManifest", { service: id, repository: repositoryID });
          continue;
        }
        const hash = createHash("sha256").update(bytes);
        if (origin.manifest) {
          const script = await readRepositoryFile(path, "actions.js", 1_000_000).catch(() => undefined);
          if (!script) {
            reject("The service’s actions.js is unavailable.");
            this.log("service.missingActions", { service: id, repository: repositoryID });
            continue;
          }
          hash.update(script);
        }
        const candidate = { ...origin, path, userWritten: local, repositoryID, mountedRepository, sourceDigest: hash.digest("hex") };
        const previous = this.candidates.get(runtimeID)?.find(item => item.repositoryID === repositoryID);
        loaded.push([runtimeID, previous && isDeepStrictEqual(previous, candidate) ? previous : candidate]);
      } catch (error) {
        reject("The service manifest could not be read as a valid definition.");
        this.log("service.invalidManifest", { service: id, repository: repositoryID, errorType: errorType(error) });
      }
    }
    if (mountedRepository) await this.mounted.requireGrant(mountedRepository);
    for (const [runtimeID, candidate] of loaded) {
      const options = candidates.get(runtimeID) ?? [];
      options.push(candidate);
      candidates.set(runtimeID, options);
    }
    for (const item of rejected) invalid.set(item.domain, [...invalid.get(item.domain) ?? [], item]);
  }

  async reload() {
    const candidates = new Map<string, ServiceCandidate[]>();
    const invalid = new Map<string, InvalidService[]>();
    const config = await this.configuration().catch(error => {
      this.log("repository.configurationUnavailable", { message: String(error) });
      return undefined;
    });
    if (config?.bundledEnabled !== false) await this.install(candidates, invalid, this.root, "bundled", config ?? {});
    for (const repo of config?.repositories ?? []) if (repo.isEnabled) {
      const name = repo.directoryName ?? repo.id;
      if (!name || /[/\\]/.test(name) || name.startsWith(".")) continue;
      try { await this.install(candidates, invalid, await confined(this.folder, "repositories/" + name), repo.id, config!); }
      catch { this.log("repository.invalidManifest", { repository: repo.id }); }
    }
    const repos = config ? await this.mounted.records().catch(() => { this.log("repository.windowsMountsUnavailable"); return []; }) : [];
    for (const repo of repos) if (repo.id !== "builtin" && repo.enabled !== false && !config?.repositories?.some(item => item.id === repo.id || repo.origin && item.origin === repo.origin) && await exists(repo.folder)) {
      try {
        await this.mounted.requireGrant(repo);
        await this.install(candidates, invalid, repo.folder, repo.id, config!, repo.mount ? repo : undefined);
      }
      catch { this.log("repository.invalidManifest", { repository: repo.id }); }
    }
    if (config && config.localEnabled !== false) {
      try {
        await confined(this.folder, "repositories/Local");
        await this.install(candidates, invalid, this.local, "local", config);
      } catch (error) { this.log("service.localRecovery", { outcome: "load", message: String(error) }); }
    }
    const catalog = new Map<string, ServiceOrigin>();
    const invalidServices: InvalidService[] = [];
    for (const runtimeID of new Set([...candidates.keys(), ...invalid.keys()])) {
      const options = [...candidates.get(runtimeID) ?? [], ...invalid.get(runtimeID) ?? []];
      const selected = options.length === 1 ? options[0] : options.find(item => item.repositoryID === config?.resolutions?.[runtimeID]) ??
        options.find(item => item.repositoryID === "bundled");
      if (selected && "view" in selected) catalog.set(selected.view.id, selected);
      else if (selected) invalidServices.push(selected);
      else this.log("service.repositoryConflict", { service: runtimeID });
    }
    for (const [id, origin] of this.catalog) {
      const current = catalog.get(id);
      if (!current || current.path !== origin.path || current.sourceDigest !== origin.sourceDigest || credentialKey(current) !== credentialKey(origin)) {
        this.retire(origin);
      }
    }
    this.catalog = catalog;
    this.candidates = candidates;
    this.invalid = invalidServices;
    this.generation++;
  }
}
