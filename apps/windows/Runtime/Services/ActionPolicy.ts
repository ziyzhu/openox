import type { ActionPolicy } from "../../Windows/Shared/contracts";
import { jsonWrite, readJson } from "../Storage/StorageRoot";

type Configuration = { format: 2; defaultPolicy?: ActionPolicy; sources: Record<string, ActionPolicy>; actions: Record<string, ActionPolicy> };
const policies: readonly ActionPolicy[] = ["ask", "allow", "block"];

export class ActionDenied extends Error {}

export class ActionPolicies {
  private saving: Promise<unknown> = Promise.resolve();
  private configuration: Configuration = { format: 2, sources: {}, actions: {} };

  constructor(private path: string) {}

  async open() {
    const saved = await readJson(this.path, this.configuration);
    if (saved.format !== 2 || !saved.sources || !saved.actions ||
      ![saved.defaultPolicy, ...Object.values(saved.sources), ...Object.values(saved.actions)].every(value => value === undefined || policies.includes(value))) {
      throw new Error("This Profile’s action permissions could not be loaded.");
    }
    this.configuration = saved;
  }

  get current() { return this.configuration; }

  get(source?: string, action?: string, fallback: ActionPolicy = "ask") {
    const config = this.configuration;
    const exact = action ? (Object.hasOwn(config.actions, action) ? config.actions[action] : undefined) : undefined;
    const inherited = source && Object.hasOwn(config.sources, source) ? config.sources[source] : undefined;
    const general = inherited ?? config.defaultPolicy;
    return { selected: (action ? exact : source ? inherited : config.defaultPolicy) ?? "inherit" as const,
      effective: exact ?? (action && general === "allow" ? fallback : general) ?? fallback };
  }

  set(source: string | undefined, action: string | undefined, value: ActionPolicy | "inherit") {
    if (value !== "inherit" && !policies.includes(value)) throw new Error("Choose a valid action permission.");
    return this.update(next => {
      const dictionary = action ? next.actions : source ? next.sources : undefined;
      const key = action ?? source;
      if (dictionary && key) {
        if (value === "inherit") delete dictionary[key];
        else Object.defineProperty(dictionary, key, { value, enumerable: true, configurable: true, writable: true });
      } else if (value === "inherit") delete next.defaultPolicy;
      else next.defaultPolicy = value;
    });
  }

  async clearMCP(namespace: string) {
    const source = namespace.replace(/^mcp:/, "");
    const actions = new Map<string, ActionPolicy>();
    let permission: ActionPolicy | undefined;
    await this.update(next => {
      if (Object.hasOwn(next.sources, source)) permission = next.sources[source];
      delete next.sources[source];
      for (const [key, policy] of Object.entries(next.actions)) {
        if (!key.startsWith(namespace + ":") && !key.startsWith(source + ":")) continue;
        actions.set(key, policy);
        delete next.actions[key];
      }
    });
    return () => this.update(next => {
      if (permission && !Object.hasOwn(next.sources, source)) Object.defineProperty(next.sources, source, { value: permission, enumerable: true, configurable: true, writable: true });
      for (const [key, policy] of actions) {
        if (!Object.hasOwn(next.actions, key)) Object.defineProperty(next.actions, key, { value: policy, enumerable: true, configurable: true, writable: true });
      }
    });
  }

  private update(change: (configuration: Configuration) => void) {
    const task = this.saving.then(async () => {
      const next = structuredClone(this.configuration);
      change(next);
      await jsonWrite(this.path, next);
      this.configuration = next;
    });
    this.saving = task.catch(() => {});
    return task;
  }
}
