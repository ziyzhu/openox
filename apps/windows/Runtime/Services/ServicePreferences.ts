import { repositoryServiceIdentity } from "@openox/protocol/repository";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { confined, jsonWrite, readJson, isMissing } from "../Storage/StorageRoot";
import type { Service } from "../../Windows/Shared/contracts";
import type { Repository } from "./Repository/Repository";
import type { ServiceOrigin } from "./Service";

export type ServicePreferences = { format: 1; names: Record<string, string> };
export class ServicePreferencesChanged extends Error {}

function emptyPreferences(): ServicePreferences { return { format: 1, names: {} }; }

export function servicePreferences(raw: unknown): ServicePreferences {
  const value = raw as Partial<ServicePreferences> | undefined;
  if (value?.format !== 1 || !value.names || typeof value.names !== "object" || Array.isArray(value.names) ||
    Object.entries(value.names).some(([key, name]) => !key || typeof name !== "string")) {
    throw new Error("The Profile’s service preferences are invalid.");
  }
  return { format: 1, names: value.names };
}

export async function loadServicePreferences(root: string) {
  return servicePreferences(await readJson<unknown>(await confined(root, ".ox/services.json"), emptyPreferences()));
}

export async function replaceServicePreferences(root: string, expected: ServicePreferences, next: ServicePreferences, check: () => void) {
  const path = await confined(root, ".ox/services.json");
  await jsonWrite(path, next, () => {
    check();
    let current: ServicePreferences;
    try { current = servicePreferences(JSON.parse(readFileSync(path, "utf8"))); }
    catch (error) {
      if (!isMissing(error)) throw error;
      current = emptyPreferences();
    }
    if (!isDeepStrictEqual(current, expected)) throw new ServicePreferencesChanged("The Profile’s service preferences changed. Review the service before editing again.");
  });
}

export function preferenceDomain(view: Service) {
  return view.kind === "device" ? view.id.replace(/^device:/, "ios:") : repositoryServiceIdentity(view.id);
}

export class ServiceNames {
  private preferences = emptyPreferences();

  constructor(private readonly repository: Repository, private readonly changed: (id: string, name: string) => void,
    private readonly log: (event: string, data?: object) => void) {}

  private get folder() { return this.repository.folder; }

  async open() {
    this.preferences = await loadServicePreferences(this.folder).catch(() => {
      this.log("service.preferencesUnavailable");
      return this.preferences;
    });
  }

  get current() { return this.preferences; }

  name(view: Service) {
    return this.preferred(preferenceDomain(view), view.name);
  }

  preferred(domain: string, fallback: string) {
    const names = this.preferences.names;
    return Object.hasOwn(names, domain) ? names[domain]! : fallback;
  }

  async replace(next: ServicePreferences, check: () => void) {
    const views = this.repository.origins().map(({ view }) => view);
    const known = new Set([...Object.keys(this.preferences.names), ...views.map(preferenceDomain)]);
    if (Object.keys(next.names).some(domain => !known.has(domain))) throw new Error("New service preferences must refer to existing services");
    const before = views.map(view => ({ view, name: this.name(view) }));
    await replaceServicePreferences(this.folder, this.preferences, next, check);
    this.preferences = next;
    for (const item of before) if (this.name(item.view) !== item.name) this.changed(item.view.id, this.name(item.view));
  }

  async save(origin: ServiceOrigin, name: string, check?: () => void) {
    const { view } = origin;
    await this.repository.available(view.id, origin);
    const next = { ...this.preferences, names: { ...this.preferences.names, [preferenceDomain(view)]: name } };
    try {
      await replaceServicePreferences(this.folder, this.preferences, next, () => {
        check?.();
        this.repository.verify(view.id, origin);
      });
    } catch (error) {
      if (error instanceof ServicePreferencesChanged) {
        const active = this.repository.origins().map(({ view }) => ({ view, name: this.name(view) }));
        this.preferences = await loadServicePreferences(this.folder);
        for (const item of active) {
          const updated = this.name(item.view);
          if (updated !== item.name) this.changed(item.view.id, updated);
        }
      }
      throw error;
    }
    this.preferences = next;
    this.changed(view.id, name);
    return { name, domain: preferenceDomain(view) };
  }
}
