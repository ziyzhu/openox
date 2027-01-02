import { shell } from "electron";
import { validateRepositoryManifest } from "@openox/protocol/manifest";
import { repositoryServiceIdentity, repositoryServiceKind, repositoryServicePath, validateRepositoryPackage, type RepositoryPackage } from "@openox/protocol/repository";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Log, errorText } from "../../../Diagnostics/Logging";
import { atomicWrite, confined, exists, inside, jsonWrite, readJson, bytesHash } from "../../Storage/StorageRoot";
import type { MCPTransport, Service as ServiceView } from "../../../Windows/Shared/contracts";
import { validateInstaller } from "../API/APIService";
import type { RemoteMCPService } from "../MCP/RemoteMCPService";
import { publicURL } from "../Web/PublicWeb/WebFetchClient";
import { repositoryProvenance, ServiceUnavailable, type ServiceOrigin } from "../Service";
import type { ServiceApproval } from "../ServiceApproval";
import { decodeService, mcpIdentity } from "../ServiceManager+Decoding";
import { validateDraft, validateServiceSource } from "../ServiceManager+Validation";
import type { ServiceNames } from "../ServicePreferences";
import type { Repository } from "./Repository";
import { SkillError, SkillFiles, type SkillSource } from "../../Skills/SkillFiles";
import { readRepositoryFile, repositoryFiles } from "./Repository+Validation";
import { encodeServicePackage, readServiceFolder, readServicePackage, serviceText } from "./ServicePackage";

export type LocalSkillOptions = { replacing?: string; createOnly?: boolean; check?: () => void };
const localOwner = { id: "repository:local", name: "Local", writable: true };
export type ImportSource = { id: string; view: ServiceView; files: Map<string, Buffer>; replacing: boolean; revision: number };
export type MCPServiceInput = { endpoint: string; name?: string; transport?: MCPTransport; faviconUrl?: string | null; replace?: string; revision?: string };

export class LocalServices {
  constructor(private readonly repository: Repository, private readonly names: ServiceNames, private readonly approval: ServiceApproval,
    private readonly mcp: RemoteMCPService, private readonly list: () => ServiceView[],
    private readonly resetConnection: (id: string) => void) {}

  private get log() { return this.repository.log; }

  validate(domain: string, check?: () => void) {
    const input = domain.trim().toLowerCase();
    const repository = this.repository;
    return repository.exclusive(async () => {
      check?.();
      const find = async () => (await repository.localPackage()).services.find(id => id === input || repositoryServiceIdentity(id) === input);
      const id = await find();
      if (!id || repositoryServiceKind(id) === "ios") throw new Error("Choose a registered draft in the Local repository.");
      const path = repositoryServicePath(id);
      const readSource = async () => new Map([...await repositoryFiles(repository.local, path, 4_000_000)]
        .map(([name, data]) => [name.slice(path.length + 1), data]));
      const files = await readSource();
      check?.();
      await validateServiceSource(id, files);
      if (!isDeepStrictEqual(files, await readSource()) || await find() !== id) throw new Error("The Local service changed during validation.");
      check?.();
      this.log("service.validated", { service: id });
      return { domain: repositoryServiceIdentity(id), valid: true as const };
    });
  }

  async publishDraft(raw: unknown, installer: string, replace: boolean) {
    const manifest = await validateDraft(raw, installer);
    const id = (manifest.kind === "api" ? "api:" : "web:") + manifest.domain;
    const files = new Map([["service.json", Buffer.from(JSON.stringify(raw, null, 2) + "\n")], ["actions.js", Buffer.from(installer)]]);
    return this.repository.exclusive(() => this.write(id, files, replace));
  }

  addMCP(input: MCPServiceInput, options?: { expected?: ServiceOrigin; check?: () => void }) {
    const endpoint = this.mcp.endpoint(input.endpoint);
    const name = input.name?.trim();
    if (input.name !== undefined && !name && input.replace) throw new Error("Enter a service name.");
    if (input.transport !== undefined && !["auto", "streamable-http", "sse"].includes(input.transport)) throw new Error("Choose a valid MCP transport.");
    const faviconUrl = typeof input.faviconUrl === "string" ? publicURL(new URL(input.faviconUrl), { httpsOnly: true }).href : input.faviconUrl;
    const check = () => { this.mcp.throwIfClosed(); options?.check?.(); };
    return this.repository.exclusive(async () => {
      check();
      const previous = input.replace ? this.repository.get(input.replace) : undefined;
      if (previous && (previous.view.kind !== "mcp" || !previous.userWritten)) throw new Error("Only Local MCP services can be edited.");
      if (options?.expected && previous !== options.expected || input.revision !== undefined && previous?.sourceDigest !== input.revision) throw new Error("The MCP service changed. Open the current settings and try again.");
      const existing = this.list().find(service => service.kind === "mcp" && service.url === endpoint.href);
      if (existing && !previous) return existing;
      if (existing && existing.id !== previous?.view.id) throw new Error("An MCP service already uses this endpoint.");
      const localPackage = await this.repository.localPackage();
      if (previous) {
        if (!localPackage.services.includes(previous.view.id) || (await this.repository.configuration()).localEnabled === false) throw new Error("The Local MCP service is no longer enabled.");
        return this.editMCP(previous, endpoint.href, name, input.transport, faviconUrl, check);
      }
      const taken = new Set([...this.repository.origins().map(origin => origin.view.id), ...localPackage.services].map(repositoryServiceIdentity));
      const host = mcpIdentity(endpoint.hostname);
      let slug = host;
      for (let index = 2; taken.has(slug); index++) slug = `${host}-${index}`;
      const transport = input.transport === "streamable-http" || input.transport === "sse" ? input.transport : undefined;
      const files = new Map([["service.json", Buffer.from(JSON.stringify({ id: slug, name: name || endpoint.hostname, endpoint: endpoint.href, transport, faviconUrl: faviconUrl ?? undefined }, null, 2) + "\n")]]);
      const id = "mcp:" + slug;
      const service = await this.write(id, files, false, true, check);
      return { ...service, local: true };
    });
  }

  private async editMCP(previous: ServiceOrigin, endpoint: string, name: string | undefined, transport: MCPTransport | undefined,
    faviconUrl: string | null | undefined, check?: () => void) {
    const id = previous.view.id;
    const folder = await confined(this.repository.folder, "repositories/Local/" + repositoryServicePath(id));
    const manifest = await confined(folder, "service.json");
    const parents = [this.repository.local, dirname(folder), folder].map(path => ({ path, info: lstatSync(path) }));
    const original = await readRepositoryFile(folder, "service.json", 512_000);
    const changed = () => new Error("The Local MCP service changed. Review the current settings and try again.");
    if (folder !== previous.path || bytesHash(original) !== previous.sourceDigest) throw changed();
    const verifyManifest = (expected: Uint8Array) => {
      for (const { path, info } of parents) {
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (!current?.isDirectory() || current.dev !== info.dev || current.ino !== info.ino) throw changed();
      }
      const current = lstatSync(manifest, { throwIfNoEntry: false });
      if (!current?.isFile() || current.nlink !== 1 || current.size !== expected.byteLength || !readFileSync(manifest).equals(expected)) throw changed();
    };
    const raw = JSON.parse(original.toString("utf8")) as Record<string, unknown>;
    const next = { ...raw, endpoint, ...(name === undefined ? {} : { name }),
      ...(transport === undefined ? {} : { transport: transport === "auto" ? undefined : transport }),
      ...(faviconUrl === undefined ? {} : { faviconUrl: faviconUrl ?? undefined }) };
    const candidate = decodeService(next, "mcp", repositoryServiceIdentity(id));
    if (!candidate) throw new Error("The MCP settings do not form a valid Local service.");
    const updated = Buffer.from(JSON.stringify(next, null, 2) + "\n");
    const authorize = () => { check?.(); this.repository.verify(id, previous); verifyManifest(original); };
    return this.mcp.suspend(id, async () => {
      authorize();
      const endpointChanged = previous.view.url !== endpoint;
      const restoreCredentials = await this.mcp.updateKeys(endpointChanged ? candidate : previous, authorize, endpointChanged);
      let restorePolicy: (() => Promise<void>) | undefined;
      let written = false;
      try {
        restorePolicy = await this.approval.clearMCP(id);
        await atomicWrite(manifest, updated, authorize);
        written = true;
        await this.repository.reload();
        const active = this.repository.get(id);
        if (active.path !== folder || active.sourceDigest !== bytesHash(updated)) throw changed();
        check?.();
        if (name !== undefined) await this.names.save(active, name, check);
        if (endpointChanged) await this.mcp.updateKeys(previous, () => {}, true).catch(() => this.log("service.mcpCredentialCleanup", { service: id }));
        this.log("service.mcpEdited", { service: id, endpointChanged });
        return { ...active.view, name: this.names.name(active.view), local: true, revision: active.sourceDigest };
      } catch (error) {
        try {
          if (written) await atomicWrite(manifest, original, () => verifyManifest(updated));
          await this.repository.reload();
          const current = this.repository.current(id);
          const restored = await Promise.allSettled([
            current?.path === previous.path && current?.view.url === previous.view.url ? restorePolicy?.() : undefined,
            current?.view.url !== endpoint ? restoreCredentials?.() : undefined,
          ]);
          if (restored.some(result => result.status === "rejected")) this.log("service.mcpRecoveryFailed", { service: id });
        } catch { this.log("service.mcpRecoveryFailed", { service: id }); }
        throw error;
      }
    });
  }

  saveSkill(skill: SkillSource, { replacing, createOnly, check }: LocalSkillOptions) {
    return this.repository.exclusive(async () => {
      const { name } = skill;
      if ((await this.repository.configuration()).localEnabled === false) throw new Error("The Local repository is disabled in this Profile.");
      if (SkillFiles.isReserved(name)) throw SkillError.reserved(name);
      if (replacing !== undefined && !SkillFiles.isLocalName(replacing)) throw SkillError.invalidName();
      SkillFiles.validate(skill);
      const { local } = this.repository;
      const original = await this.repository.localPackage();
      const target = await confined(local, "skills/" + name);
      const existing = await exists(target);
      if (existing && (createOnly || replacing !== name)) throw SkillError.exists(name);
      await mkdir(dirname(target), { recursive: true });
      const staging = join(local, ".new-" + randomUUID()), retired = join(local, ".old-" + randomUUID());
      let installed = false;
      try {
        await mkdir(staging);
        for (const [path, text] of SkillFiles.files(skill)) {
          const file = await confined(staging, path);
          await mkdir(dirname(file), { recursive: true });
          await atomicWrite(file, Buffer.from(text));
        }
        check?.();
        if (existing) await rename(target, retired);
        await rename(staging, target);
        installed = true;
        await this.writeSkills(original, [...original.skills.filter(item => item !== replacing && item !== name), name], check);
        if (replacing !== undefined && replacing !== name) await rm(await confined(local, "skills/" + replacing), { recursive: true, force: true });
      } catch (error) {
        if (installed) {
          await rm(target, { recursive: true, force: true });
          await jsonWrite(join(local, "repository.json"), original);
        }
        if (await exists(retired)) await rename(retired, target);
        throw error;
      } finally { await rm(staging, { recursive: true, force: true }); }
      await rm(retired, { recursive: true, force: true });
      this.log("skill.saved", { files: Object.keys(skill.resources).length + 1 });
      return { ...skill, owner: localOwner };
    });
  }

  deleteSkill(name: string) {
    return this.repository.exclusive(async () => {
      const original = await this.repository.localPackage();
      if (!original.skills.includes(name)) throw SkillError.missing(name);
      await this.writeSkills(original, original.skills.filter(item => item !== name));
      await rm(await confined(this.repository.local, "skills/" + name), { recursive: true, force: true });
      this.log("skill.deleted", {});
    });
  }

  private async writeSkills(original: RepositoryPackage, skills: string[], check?: () => void) {
    const { contentHash: _, ...fields } = original;
    const next = { ...fields, skills: skills.sort() };
    const valid = validateRepositoryPackage(next, "external");
    if ("error" in valid) throw new Error(`The Local repository can't be saved: ${valid.error}.`);
    await jsonWrite(join(this.repository.local, "repository.json"), next, check);
    await this.repository.reload();
  }

  private async write(id: string, files: Map<string, Buffer>, replacing: boolean, refresh = true, check?: () => void) {
    const local = this.repository.local;
    const original = await this.repository.localPackage();
    const identity = repositoryServiceIdentity(id);
    const existing = original.services.find(item => repositoryServiceIdentity(item) === identity);
    if (existing && existing !== id) throw new Error("A different local service already uses this ID.");
    if (replacing !== !!existing) throw new Error(existing ? "Review and approve replacing the local service." : "There is no local service to replace.");
    if (!existing && original.services.length >= 256) throw new Error("The Local repository already has 256 services.");
    const configPath = await this.repository.configurationPath();
    const config = await this.repository.configuration();
    if (refresh && config.localEnabled === false) throw new Error("The Local repository is disabled in this Profile.");
    const raw = JSON.parse(serviceText(files, "service.json")) as Record<string, unknown>;
    const next = decodeService(raw, repositoryServiceKind(id), identity);
    if (!next || next.view.id !== id) throw new Error("The service manifest does not match its package.");
    const updatedConfig = { ...config, resolutions: { ...config.resolutions, [identity]: "local" } };
    const enabled = config.disabledServices?.local?.includes(identity) !== true;
    const target = await confined(local, repositoryServicePath(id));
    if (!existing && await exists(target)) throw new Error("Local service source already exists.");
    await mkdir(dirname(target), { recursive: true });
    const staging = join(local, ".new-" + randomUUID());
    const predecessor = join(local, ".previous-" + randomUUID());
    let backedUp = false, installed = false, packageWritten = false, configWritten = false;
    try {
      await mkdir(staging);
      for (const [name, content] of files) await atomicWrite(await confined(staging, name), content);
      check?.();
      if (existing) { await rename(target, predecessor); backedUp = true; }
      if (check) renameSync(staging, target);
      else await rename(staging, target);
      installed = true;
      if (!existing || original.contentHash) {
        const { contentHash: _, ...packageFields } = original;
        await jsonWrite(join(local, "repository.json"), { ...packageFields, services: existing ? original.services : [...original.services, id].sort() }, check);
        packageWritten = true;
      }
      await jsonWrite(configPath, updatedConfig, check);
      configWritten = true;
      if (refresh) {
        await this.repository.reload();
        if (enabled && this.repository.current(id)?.path !== target) throw new Error("The Local repository could not activate the installed service.");
      }
    } catch (error) {
      if (installed) await rm(target, { force: true, recursive: true });
      if (backedUp) await rename(predecessor, target);
      if (packageWritten) await jsonWrite(join(local, "repository.json"), original);
      if (configWritten) await jsonWrite(configPath, config);
      if (refresh && configWritten) await this.repository.reload().catch(reloadError => Log.service.error(`Repository.rollback reload failed error=${errorText(reloadError)}`));
      throw error;
    } finally { await rm(staging, { recursive: true, force: true }); }
    if (backedUp) await rm(predecessor, { force: true, recursive: true }).catch(() => this.log("service.replacementCleanup", { service: id }));
    this.resetConnection(id);
    this.log("service.installed", { service: id, replaced: replacing });
    return { ...next.view, enabled };
  }

  async migrate() {
    const legacy = await confined(this.repository.folder, ".ox/windows-services");
    if (!(await exists(legacy))) return;
    for (const kind of ["web", "mcp"]) {
      const folder = await confined(legacy, kind);
      if (!(await exists(folder))) continue;
      for (const item of await readdir(folder, { withFileTypes: true })) {
        if (!item.isDirectory() || item.name.startsWith(".")) continue;
        const root = await confined(folder, item.name);
        const local = await this.repository.localPackage();
        if (local.services.some(id => repositoryServiceIdentity(id) === item.name)) continue;
        const source = await this.prepareImport(root, true, true).catch(error => {
          this.log("service.migrationSkipped", { service: item.name, message: error instanceof Error ? error.message : "Invalid source" });
          return undefined;
        });
        if (source && !source.replacing) await this.write(source.id, source.files, false, false);
      }
    }
    await rename(legacy, legacy + ".migrated");
  }

  async prepareImport(path: string, folder: boolean, migrating = false): Promise<ImportSource> {
    const packageFile = folder ? undefined : await readServicePackage(path);
    const files = packageFile?.files ?? await readServiceFolder(path);
    let raw = JSON.parse(serviceText(files, "service.json")) as Record<string, unknown>;
    const kind = typeof raw.endpoint === "string" && typeof raw.id === "string" ? "mcp" : raw.kind === "api" ? "api" : "web";
    const name = kind === "mcp" ? raw.id : raw.domain;
    if (typeof name !== "string" || !/^[a-z0-9](?:[a-z0-9._-]{0,245}[a-z0-9])?$/.test(name)) throw new Error("Invalid service ID.");
    const id = kind + ":" + name;
    if (packageFile && packageFile.id !== id) throw new Error("The service manifest does not match its package.");
    const origin = decodeService(raw, kind, name);
    if (!origin) throw new Error("The service manifest is invalid.");
    if (origin.manifest) {
      const identity = kind === "api" ? id : name;
      let validation = validateRepositoryManifest(raw, identity);
      if (!validation.ok && migrating) {
        const builtIn = await readJson<{ faviconUrl: string } | undefined>(join(this.repository.root, "web", "openox.ai", "service.json"), undefined);
        if (builtIn?.faviconUrl) {
          raw = { ...raw, faviconUrl: builtIn.faviconUrl };
          validation = validateRepositoryManifest(raw, identity);
          if (validation.ok) files.set("service.json", Buffer.from(JSON.stringify(raw, null, 2) + "\n"));
        }
      }
      if (!validation.ok) throw new Error(validation.errors.join("\n"));
      await validateInstaller(serviceText(files, "actions.js"), validation.manifest);
    }
    const local = await this.repository.localPackage();
    const existing = local.services.find(item => repositoryServiceIdentity(item) === name);
    if (existing && existing !== id) throw new Error("A different local service already uses this ID.");
    return { id, view: origin.view, files, replacing: existing === id, revision: this.repository.revision };
  }

  importService(source: ImportSource) {
    return this.repository.exclusive(async () => {
      if (source.revision !== this.repository.revision) throw new Error("Services changed since the preview opened. Review this package again.");
      return this.write(source.id, source.files, source.replacing);
    });
  }

  exportService(id: string) {
    return this.repository.exclusive(async () => {
      const origin = this.repository.get(id);
      const kind = origin.view.kind;
      if (!origin.userWritten || !origin.path || (kind !== "api" && kind !== "web")) throw new Error("Only Local web or API services can be shared.");
      const source = await this.prepareImport(origin.path, true);
      const identity = repositoryServiceIdentity(id);
      return { name: identity + ".service", bytes: await encodeServicePackage(kind, identity, source.files) };
    });
  }

  remove(id: string, options?: { expected?: ServiceOrigin; check?: () => void; disconnectRemoteMCP?: boolean }) {
    const repository = this.repository;
    return repository.exclusive(async () => {
      const entry = await repository.available(id, options?.expected);
      const check = () => { options?.check?.(); repository.verify(id, entry); };
      const domain = entry.manifest?.domain ?? id;
      const kind = entry.view.kind;
      const path = entry.path;
      const result = { domain, kind, deleted: true as const };
      if (!path) throw new ServiceUnavailable("The service source is unavailable.");
      const changed = () => new ServiceUnavailable("The service source changed. Review it before deleting.");
      const files = ["", "service.json", ...(entry.manifest ? ["actions.js"] : [])].map(name => ({ name, info: lstatSync(join(path, name)) }));
      const verifyFiles = (folder: string, moved = false) => {
        for (const item of files) {
          const stat = lstatSync(join(folder, item.name), { throwIfNoEntry: false });
          if (!stat || stat.isSymbolicLink() || stat.dev !== item.info.dev || stat.ino !== item.info.ino ||
              (item.name || !moved) && (stat.size !== item.info.size || stat.ctimeMs !== item.info.ctimeMs || stat.mtimeMs !== item.info.mtimeMs)) throw changed();
        }
      };
      const digest = createHash("sha256").update(await readRepositoryFile(path, "service.json", 512_000));
      if (entry.manifest) digest.update(await readRepositoryFile(path, "actions.js", 1_000_000));
      if (digest.digest("hex") !== entry.sourceDigest) throw changed();
      const clearMCP = () => this.mcp.suspend(id, async () => {
        await this.approval.clearMCP(id);
        await this.mcp.updateKeys(entry, () => {}, true);
      });
      if (!entry.userWritten || !inside(repository.local, path)) {
        if (kind !== "mcp" || !options?.disconnectRemoteMCP) throw new Error("Only Local services can be deleted here.");
        await repository.available(id, entry);
        check();
        verifyFiles(path);
        await clearMCP();
        return result;
      }
      const parents = [repository.local, dirname(path)].map(folder => ({ folder, info: lstatSync(folder) }));
      const verifyParents = () => {
        for (const parent of parents) {
          const info = lstatSync(parent.folder, { throwIfNoEntry: false });
          if (!info?.isDirectory() || info.dev !== parent.info.dev || info.ino !== parent.info.ino) throw changed();
        }
      };
      const manifest = join(repository.local, "repository.json");
      const configPath = await repository.configurationPath();
      const readDocument = (file: string) => {
        const info = lstatSync(file, { throwIfNoEntry: false });
        if (!info) return undefined;
        if (!info.isFile() || info.nlink !== 1 || info.size > 1_000_000) throw changed();
        return readFileSync(file, "utf8");
      };
      const originalManifest = readDocument(manifest);
      const originalConfig = readDocument(configPath);
      const original = await repository.localPackage();
      const config = await repository.configuration();
      const { contentHash: _, ...packageFields } = original;
      const identity = repositoryServiceIdentity(id);
      const resolutions = { ...config.resolutions };
      const hadLocalResolution = resolutions[identity] === "local";
      if (hadLocalResolution) delete resolutions[identity];
      const nextManifest = { ...packageFields, services: original.services.filter(item => item !== id) };
      const nextConfig = { ...config, resolutions };
      const quarantine = await mkdtemp(join(repository.local, ".ox-removal-"));
      const staged = join(quarantine, basename(path));
      let manifestWritten = false, configWritten = false, moved = false;
      const expectedDocument = (file: string, expected: string | undefined) => {
        if (readDocument(file) !== expected) throw changed();
      };
      const serialized = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
      const rollback = async (file: string, current: unknown, previous: string | undefined) => {
        const verify = () => expectedDocument(file, serialized(current));
        try {
          if (previous !== undefined) await atomicWrite(file, previous, verify);
          else { verify(); unlinkSync(file); }
        } catch { this.log("service.removalRollbackBlocked", { service: id }); }
      };
      try {
        check();
        verifyParents();
        verifyFiles(path);
        renameSync(path, staged);
        moved = true;
        verifyFiles(staged, true);
        const commit = () => {
          check();
          if (lstatSync(path, { throwIfNoEntry: false })) throw changed();
        };
        await jsonWrite(manifest, nextManifest, () => { commit(); expectedDocument(manifest, originalManifest); });
        manifestWritten = true;
        if (hadLocalResolution) {
          await jsonWrite(configPath, nextConfig, () => { commit(); expectedDocument(configPath, originalConfig); });
          configWritten = true;
        }
        commit();
        expectedDocument(manifest, serialized(nextManifest));
        if (configWritten) expectedDocument(configPath, serialized(nextConfig));
        verifyFiles(staged, true);
        await shell.trashItem(staged);
      } catch (error) {
        if (moved && !lstatSync(path, { throwIfNoEntry: false })) {
          try { verifyParents(); renameSync(staged, path); } catch { this.log("service.removalRecoveryNeeded", { service: id }); }
        } else if (moved) this.log("service.removalRecoveryNeeded", { service: id });
        if (manifestWritten) await rollback(manifest, nextManifest, originalManifest);
        if (configWritten) await rollback(configPath, nextConfig, originalConfig);
        throw error;
      } finally { await rmdir(quarantine).catch(() => {}); }
      await repository.reload();
      if (kind === "mcp") { await clearMCP(); return result; }
      const replacement = repository.current(id);
      return { ...result, source: "local", ...(replacement?.repositoryID ? { replacementRepository: replacement.repositoryID,
        replacementProvenance: repositoryProvenance(replacement) } : {}) };
    });
  }
}
