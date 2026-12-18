import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import git, { type AuthCallback, type HttpClient } from "isomorphic-git";
import http from "isomorphic-git/http/node";
import type { Vault } from "../../../Windows/Main/providers";
import { confined, exists, jsonWrite, readJson, bytesHash } from "../../Storage/StorageRoot";
import { redactSecrets } from "../../Credentials/SecretAttempt";
import type { SecretInputReference, SecretInputs, SecretScope } from "../../Credentials/SecretInputs";
import { prepareRepositorySnapshot } from "../../Storage/RepositoryMigrator";
import type { InstalledRepository, Repository } from "./Repository";
import { installedRepositories } from "./Repository+Sources";
import { errorText } from "../../../Diagnostics/Logging";

export function repositoryURL(input: string) {
  const url = new URL(input.trim());
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTPS Git repository URL without credentials, query or fragment.");
  }
  return url;
}

export function gitCredentialDestination(serviceID: string) {
  const host = serviceID.slice("git:".length);
  const url = URL.parse("https://" + host);
  if (!serviceID.startsWith("git:") || !url || url.hostname !== host || url.host !== host || url.href !== url.origin + "/") {
    throw new Error("Use git:<origin hostname> as the protected Git recipient.");
  }
  return url.origin;
}

export function repositoryTransport(origin: URL, token?: string, signal?: AbortSignal) {
  const credential = token?.trim();
  if (credential && (/[^!-~]/.test(credential) || credential.length > 16_384)) throw new Error("Enter a single-line Git access token.");
  const deadline = AbortSignal.timeout(120_000);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const basePath = origin.pathname.replace(/\/+$/, "");
  const matchesOrigin = (input: string) => {
    const url = URL.parse(input);
    return !!url && url.origin === origin.origin && !url.username && !url.password &&
      (!credential || url.pathname === basePath || url.pathname.startsWith(basePath + "/"));
  };
  const authorization = credential ? "Basic " + Buffer.from("x-access-token:" + credential).toString("base64") : undefined;
  const transport: HttpClient = {
    async request(request) {
      let url = request.url;
      for (let redirects = 0; redirects <= 5; redirects++) {
        active.throwIfAborted();
        if (!matchesOrigin(url)) throw new Error("The Git operation left the approved repository origin.");
        const headers = authorization ? { ...request.headers, Authorization: authorization } : request.headers;
        const response = await http.request({ ...request, headers, url, signal: active,
          fetchOptions: { ...request.fetchOptions, followRedirects: false } });
        const location = response.headers?.location;
        if (!location || response.statusCode < 300 || response.statusCode >= 400) return { ...response, url };
        await response.body?.return?.();
        if (request.body || !["GET", "HEAD"].includes((request.method ?? "GET").toUpperCase())) throw new Error("The Git operation requires the final repository URL.");
        url = new URL(location, url).href;
      }
      throw new Error("The Git server redirected too many times.");
    },
  };
  const onAuth: AuthCallback | undefined = credential ? url => {
    active.throwIfAborted();
    if (!matchesOrigin(url)) return { cancel: true };
    return { username: "x-access-token", password: credential };
  } : undefined;
  return { http: transport, onAuth, active };
}

export async function cloneRepositorySnapshot(folder: string, origin: URL, token?: string, commit?: string, signal?: AbortSignal) {
  if (commit !== undefined && !/^[a-f0-9]{40}$/.test(commit)) throw new Error("Use the full 40-character commit hash.");
  const { active, ...transport } = repositoryTransport(origin, token, signal);
  try {
    await git.clone({ fs, ...transport, dir: folder, url: origin.href, depth: commit ? undefined : 1, singleBranch: !commit, noCheckout: !!commit });
    active.throwIfAborted();
    if (commit) {
      const found = await git.readCommit({ fs, dir: folder, oid: commit });
      if (found.oid !== commit) throw new Error("The repository does not contain the requested commit.");
      await git.checkout({ fs, dir: folder, ref: commit });
    }
    active.throwIfAborted();
  } catch (error) {
    active.throwIfAborted();
    if (token) throw new Error(String(redactSecrets(errorText(error), [token, "x-access-token:" + token.trim()])));
    throw error;
  }
}

type SnapshotJournal = { next: InstalledRepository; previous?: InstalledRepository; legacyID?: string; credential?: true };

export class RemoteRepositories {
  private readonly downloads = new Set<string>();
  private readonly snapshotRecovery = new Set<string>();
  private actions = new AbortController();

  constructor(private readonly repository: Repository, private readonly vault: Vault, private readonly secretInputs: SecretInputs) {}

  get syncing() { return this.downloads.size > 0; }

  interrupt() {
    this.actions.abort(new Error("The Profile changed during the repository operation."));
    this.actions = new AbortController();
  }

  close() {
    this.actions.abort(new Error("The Profile closed during the repository operation."));
  }

  token(origin: URL, reference: SecretInputReference, scope: SecretScope) {
    scope.check();
    const id = "git:" + origin.hostname;
    if (origin.origin !== gitCredentialDestination(id)) throw new Error("Use the approved Git origin with its standard HTTPS port.");
    return this.secretInputs.resolve(reference, id, scope.id, origin.origin);
  }

  private credentialKey(id: string, origin: string) {
    return "git:" + id + ":" + bytesHash(origin);
  }

  private async gitRepository(origin: string) {
    const configuration = await this.repository.configuration();
    const current = configuration.repositories?.find(repo => repo.origin === origin);
    const legacy = current ? undefined : (await this.repository.mounted.records()).find(repo => repo.origin === origin);
    return { configuration, current, legacy };
  }

  private async snapshotDirectory(record: InstalledRepository) {
    const name = record.directoryName ?? record.id;
    if (!name || /[/\\]/.test(name) || name.startsWith(".")) throw new Error("Invalid repository directory.");
    return confined(this.repository.folder, "repositories/" + name);
  }

  async recover() {
    const log = this.repository.log;
    const staging = await confined(this.repository.profileRoot, "git-staging");
    if (!(await exists(staging))?.isDirectory()) return;
    for (const entry of await readdir(staging, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
      let recoveringOrigin: string | undefined;
      try {
        const operation = await confined(staging, entry.name);
        const journal = await readJson<SnapshotJournal | undefined>(await confined(operation, "transaction.json"), undefined);
        if (!journal) { await rm(operation, { recursive: true, force: true }); continue; }
        const record = journal.next;
        if (!/^[a-f0-9-]{36}$/.test(record.id) || !record.origin || repositoryURL(record.origin).href !== record.origin) {
          throw new Error("Invalid snapshot journal.");
        }
        recoveringOrigin = record.origin;
        const destination = await this.snapshotDirectory(record);
        const pending = await confined(operation, "next");
        const backup = await confined(operation, "previous");
        const configuration = await this.repository.configuration();
        const previous = configuration.repositories?.find(repo => repo.id === record.id);
        const credentialKey = this.credentialKey(record.id, record.origin);
        const pendingKey = credentialKey + ":pending:" + entry.name;
        const legacy = journal.legacyID && (await this.repository.mounted.records()).some(repo => repo.id === journal.legacyID && repo.origin === record.origin);
        if (!isDeepStrictEqual(previous, journal.previous) && !isDeepStrictEqual(previous, record) ||
          journal.legacyID && !previous && !legacy) throw new Error("Repository changed during recovery.");
        if (!await exists(destination) && await exists(backup)) await rename(backup, destination);
        else if (!await exists(pending) && await exists(destination)) {
          if (!await this.repository.package(destination)) throw new Error("The recovered snapshot is invalid.");
          await jsonWrite(await this.repository.configurationPath(), { ...configuration,
            repositories: [...(configuration.repositories ?? []).filter(repo => repo.id !== record.id), record] });
          if (journal.credential) {
            const token = await this.vault.serviceKey(pendingKey);
            if (token) await this.vault.saveServiceKey(credentialKey, token);
          }
          if (journal.legacyID) await this.vault.saveServiceKey("git:" + record.id, "");
        }
        if (journal.credential) await this.vault.saveServiceKey(pendingKey, "");
        await rm(operation, { recursive: true, force: true });
        log("repository.snapshotRecovered", { repository: record.id });
      } catch {
        if (recoveringOrigin) this.snapshotRecovery.add(recoveringOrigin);
        log("repository.snapshotRecoveryFailed", { operation: entry.name });
      }
    }
  }

  async connect(origin: URL, commit?: string, token?: string, signal?: AbortSignal, verify?: () => void, syncID?: string) {
    const log = this.repository.log;
    if (this.downloads.has(origin.href)) throw new Error("This Git repository is already being refreshed.");
    if (this.snapshotRecovery.has(origin.href)) throw new Error("Reopen the Profile to recover this repository.");
    const active = signal ? AbortSignal.any([signal, this.actions.signal]) : this.actions.signal;
    const check = () => { active.throwIfAborted(); verify?.(); };
    this.downloads.add(origin.href);
    let operation: string | undefined;
    let cleanup = true;
    try {
      check();
      const initial = await this.gitRepository(origin.href);
      const identity = initial.current ?? initial.legacy;
      if (syncID && identity?.id !== syncID) throw new Error("The repository was disconnected.");
      const id = identity?.id ?? randomUUID();
      const pin = syncID ? identity?.commit : commit;
      const credentialKey = this.credentialKey(id, origin.href);
      const saved = await this.vault.serviceKey(credentialKey);
      if (token === undefined && !saved && initial.legacy && await this.vault.serviceKey("git:" + id)) {
        throw new Error("Reconnect this repository with its access token to bind the credential to the Git address.");
      }
      operation = await confined(this.repository.profileRoot, "git-staging/" + randomUUID());
      const pendingKey = credentialKey + ":pending:" + basename(operation);
      const next = join(operation, "next");
      const backup = join(operation, "previous");
      await mkdir(next, { recursive: true });
      check();
      await cloneRepositorySnapshot(next, origin, token ?? saved, pin, active);
      await prepareRepositorySnapshot(next);
      const manifest = await this.repository.package(next);
      if (!manifest) throw new Error("The repository does not include a valid OpenOx repository.json.");
      await this.repository.validateContents(next, manifest);
      await rm(join(next, ".git"), { recursive: true, force: true });
      await this.repository.exclusive(async () => {
        check();
        const latest = await this.gitRepository(origin.href);
        if ((latest.current ?? latest.legacy)?.id !== identity?.id) throw new Error("The repository changed during download.");
        const stem = manifest.name.normalize("NFC").replace(/[^\p{L}\p{N} ._-]/gu, " ").trim().replace(/^[. ]+|[. ]+$/g, "").slice(0, 48);
        const directoryName = latest.current?.directoryName ?? (latest.current ? latest.current.id : (stem || "Repository") + "-" + id.slice(0, 8));
        const record = { id, origin: origin.href, isEnabled: latest.current?.isEnabled ?? latest.legacy?.enabled ?? true, directoryName, ...(pin ? { commit: pin } : {}) };
        const destination = await this.snapshotDirectory(record);
        await mkdir(dirname(destination), { recursive: true });
        const existing = await exists(destination);
        if (existing && (!latest.current || !existing.isDirectory())) throw new Error("The repository destination is already in use.");
        await jsonWrite(join(operation!, "transaction.json"), {
          next: record, previous: latest.current, legacyID: latest.legacy?.id, ...(token !== undefined ? { credential: true } : {}),
        } satisfies SnapshotJournal, check);
        let stagedToken = false;
        let movedOld = false;
        let promoted = false;
        try {
          if (token !== undefined) {
            await this.vault.saveServiceKey(pendingKey, token, { check });
            stagedToken = true;
          }
          check();
          if (existing) { await rename(destination, backup); movedOld = true; }
          await rename(next, destination);
          promoted = true;
          await jsonWrite(await this.repository.configurationPath(), { ...latest.configuration,
            repositories: [...(latest.configuration.repositories ?? []).filter(repo => repo.id !== id), record] }, check);
        } catch (error) {
          try {
            if (promoted) await rename(destination, next);
            if (movedOld) await rename(backup, destination);
          } catch {
            cleanup = false;
            this.snapshotRecovery.add(origin.href);
            log("repository.snapshotRollbackFailed", { repository: id });
          }
          if (stagedToken && cleanup) await this.vault.saveServiceKey(pendingKey, "");
          throw error;
        }
        if (stagedToken) {
          try {
            await this.vault.saveServiceKey(credentialKey, token!);
            await this.vault.saveServiceKey(pendingKey, "");
          } catch {
            cleanup = false;
            this.snapshotRecovery.add(origin.href);
            throw new Error("The repository was refreshed. Reopen the Profile to finish saving its access token.");
          }
        }
        if (latest.legacy) {
          await this.vault.saveServiceKey("git:" + id, "").catch(() => log("repository.legacyCredentialCleanupFailed", { repository: id }));
        }
        await this.repository.reload();
      });
      return { id, name: manifest.name, origin: origin.href, commit: pin ?? null, serviceCount: manifest.services.length, skillCount: manifest.skills.length, connected: true };
    } finally {
      this.downloads.delete(origin.href);
      if (operation && cleanup) await rm(operation, { recursive: true, force: true }).catch(() => log("repository.snapshotCleanupFailed"));
    }
  }

  async add(folder: string, verify?: () => void) {
    return (await this.connectMounted(folder, undefined, undefined, verify)).added;
  }

  connectMounted(folder: string, signal?: AbortSignal, mount?: string, verify?: () => void) {
    const active = signal ? AbortSignal.any([signal, this.actions.signal]) : this.actions.signal;
    return this.repository.exclusive(async () => {
      const check = () => { active.throwIfAborted(); verify?.(); };
      check();
      const mounted = this.repository.mounted;
      const repos = await mounted.records();
      const mountID = mount && mounted.mountID(mount);
      const existing = repos.find(item => item.id !== "builtin" && !item.origin && item.folder === folder && item.mount === mount);
      const record = { ...(existing ?? { id: randomUUID(), name: basename(folder), folder }), ...(mount ? { mount, mountID: mountID || undefined } : {}) };
      await mounted.requireGrant(record);
      const config = await this.repository.package(folder);
      if (!config) throw new Error("Choose an OpenOx repository with repository.json.");
      await this.repository.validateContents(folder, config);
      await mounted.requireGrant(record);
      if (!existing || existing.mountID !== record.mountID) {
        await mounted.save([...repos.filter(repo => repo.id !== record.id), { ...record, name: config.name }], () => {
          check();
          mounted.checkGrant(record);
        });
        await this.repository.reload();
      }
      return { id: record.id, name: config.name, serviceCount: config.services.length, skillCount: config.skills.length, added: !existing };
    });
  }

  async clone(origin: string, token: string) {
    await this.connect(repositoryURL(origin), undefined, token.trim() || undefined);
  }

  async sync(id: string, signal?: AbortSignal, verify?: () => void) {
    if (id === "builtin" || id === "bundled" || id === "local") throw new Error("Choose a remote or mounted repository.");
    const current = (await installedRepositories(this.repository)).find(repo => repo.id === id);
    if (!current) throw new Error("The repository is unavailable.");
    if (current.origin) {
      const { name, serviceCount, skillCount } = await this.connect(repositoryURL(current.origin), undefined, undefined, signal, verify, id);
      return { id, name, serviceCount, skillCount, synced: true };
    }
    return this.repository.exclusive(async () => {
      signal?.throwIfAborted();
      verify?.();
      const active = (await this.repository.mounted.records()).find(repo => repo.id === id && repo.folder === current.folder);
      if (!active) throw new Error("The repository was disconnected.");
      await this.repository.mounted.requireGrant(active);
      const manifest = await this.repository.package(active.folder);
      if (!manifest) throw new Error("The mounted folder no longer contains an OpenOx repository.");
      await this.repository.validateContents(active.folder, manifest);
      await this.repository.reload();
      return { id, name: manifest.name, serviceCount: manifest.services.length, skillCount: manifest.skills.length, synced: true };
    });
  }

  async remove(id: string, check?: () => void) {
    if (["builtin", "bundled", "local", "development"].includes(id)) throw new Error("Choose a remote or mounted repository.");
    const log = this.repository.log;
    return this.repository.exclusive(async () => {
      check?.();
      const config = await this.repository.configuration();
      const installed = config.repositories?.find(repo => repo.id === id);
      const legacy = await this.repository.mounted.records();
      const previous = legacy.find(repo => repo.id === id);
      if (!installed && !previous) throw new Error("The repository is unavailable.");
      const origin = installed?.origin ?? previous?.origin;
      if (origin && this.snapshotRecovery.has(origin)) {
        const staged = await confined(this.repository.profileRoot, "git-staging");
        const entries = (await exists(staged))?.isDirectory() ? await readdir(staged, { withFileTypes: true }) : [];
        for (const entry of entries) {
          if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
          const operation = await confined(staged, entry.name);
          const journal = await readJson<SnapshotJournal | undefined>(await confined(operation, "transaction.json"), undefined);
          if (journal?.next.id !== id || journal.next.origin !== origin) continue;
          check?.();
          await rm(await confined(operation, "transaction.json"));
          if (journal.credential) {
            await this.vault.saveServiceKey(this.credentialKey(id, origin) + ":pending:" + entry.name, "")
              .catch(() => log("repository.credentialCleanupFailed", { repository: id }));
          }
        }
        this.snapshotRecovery.delete(origin);
      }
      const changes = { ...config, repositories: (config.repositories ?? []).filter(repo => repo.id !== id),
        resolutions: Object.fromEntries(Object.entries(config.resolutions ?? {}).filter(([, repository]) => repository !== id)),
        disabledServices: Object.fromEntries(Object.entries(config.disabledServices ?? {}).filter(([repository]) => repository !== id)) };
      if (previous) {
        await this.repository.mounted.save(legacy.filter(repo => repo.id !== id), check);
      }
      try { await jsonWrite(await this.repository.configurationPath(), changes, check); }
      catch (error) {
        if (previous) await this.repository.mounted.save(legacy);
        throw error;
      }
      for (const key of ["git:" + id, ...(installed?.origin ? [this.credentialKey(id, installed.origin)] : [])]) {
        await this.vault.saveServiceKey(key, "").catch(() => log("repository.credentialCleanupFailed", { repository: id }));
      }
      await this.repository.reload();
      return { id, disconnected: true };
    });
  }
}
