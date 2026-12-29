import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { LogFile } from "../../Diagnostics/LogFile";
import { LogPrivacy } from "../../Diagnostics/LogPrivacy";
import type { ProviderDefinition, Providers } from "../../Windows/Main/providers";
import type { ModelChoice } from "../../Windows/Shared/contracts";
import type { Services } from "../Services/ServiceManager";
import { servicePreferences } from "../Services/ServicePreferences";
import { Actions } from "../VM/Actions";
import { remoteAgentConfiguration, remoteAgentConfigurationJSON, validatedRemoteAgentConfiguration, type RemoteAgentConfiguration, type RemoteAgentDirectory } from "../Agent/Connection/RemoteAgentDirectory";
import { OxFunctionError } from "../VM/OxFunctionError";
import { fileBytes } from "../Storage/StorageRoot";

type AppStatus = { app: object; profiles: object; notifications: object; connections: object };
export type AppFileSources = {
  folder: string;
  providers: Providers;
  services: Services;
  agents(): RemoteAgentDirectory;
  status(): Promise<AppStatus>;
  language(): { selection: string; locale: string };
  setLanguage(language: string): Promise<void>;
  defaultModel(): ModelChoice | undefined;
  setDefaultModel(model: ModelChoice): Promise<void>;
};
export type AppFileAccess = { approve(action: string, purpose: string, args?: unknown): Promise<void>; temporary: boolean; revisions: Map<string, string> };
type ModelSelection = { providerID: string; modelID: string };
type Catalog = { format: 2; providers: ProviderDefinition[]; defaultModel?: ModelSelection };

const editable = ["settings.json", "providers.json", "services.json", "agents.json"];
const files = [...editable, "policy.json", "status.json", "logs.jsonl"];
const configurationBytes = 200 * 1024;
const actionFolder = "app/actions/";
const purpose = "Read app configuration";

const actionFilename = (action: string) => encodeURIComponent(action) + ".json";

function configurationText(value: unknown) {
  const sorted = (item: unknown): unknown => Array.isArray(item) ? item.map(sorted)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, sorted(entry)])) : item;
  return JSON.stringify(sorted(value), null, 2) + "\n";
}

function info(path: string, directory = false) {
  return { path, name: path.split("/").at(-1)!, kind: directory ? "directory" : "file", size: 0, mtimeMs: 0, cloud: null };
}

function fields(value: unknown, allowed: string[], message: string) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(message);
  return value as Record<string, unknown>;
}

function catalog(value: unknown, providers: Providers): Catalog {
  const raw = fields(value, ["format", "providers", "defaultModel"], "Unsupported provider configuration fields");
  if (raw.format !== 2 || !Array.isArray(raw.providers)) throw new Error("Invalid or unsupported provider catalog");
  const definitions = raw.providers.map(item => providers.validate(item));
  if (new Set(definitions.map(item => item.id)).size !== definitions.length) throw new Error("Invalid or unsupported provider catalog");
  if (raw.defaultModel === undefined) return { format: 2, providers: definitions };
  const selection = fields(raw.defaultModel, ["providerID", "modelID"], "Unsupported default-model fields");
  if (typeof selection.providerID !== "string" || typeof selection.modelID !== "string") throw new Error("Unsupported default-model fields");
  return { format: 2, providers: definitions, defaultModel: { providerID: selection.providerID, modelID: selection.modelID } };
}

export class AppFiles {
  constructor(private readonly sources: AppFileSources, private readonly access: AppFileAccess) {}

  static available(folder: string) { return !existsSync(join(folder, "app")); }

  async operation(operation: string, path: string, args: Record<string, unknown>, signal?: AbortSignal) {
    if (!AppFiles.available(this.sources.folder) || path.split("/").some(part => part === "." || part === "..")) {
      throw new Error("The app mount is unavailable or its path is invalid");
    }
    const directory = path === "app" || path === "app/actions";
    const action = this.action(path);
    if (!directory && !action && !files.includes(path.slice("app/".length))) return undefined;
    switch (operation) {
      case "info": return info(path, directory);
      case "list":
        if (!directory) throw new Error(`Not an app directory: ${path}`);
        return path === "app" ? [...files.map(name => info("app/" + name)), info("app/actions", true)]
          : this.actions().map(name => info(actionFolder + actionFilename(name)));
      case "read": {
        if (directory) throw new Error("Cannot read an app directory");
        const text = await this.text(path, action);
        if (Buffer.byteLength(text) > fileBytes) throw new Error("App file exceeds the read safety limit");
        if (this.editable(path)) this.access.revisions.set(path, text);
        return { text, truncated: false, unsupported: null };
      }
      case "write": {
        if (this.access.temporary) throw new OxFunctionError("permission_denied", "Temporary conversations cannot change app configuration.", "Continue in a saved conversation to change it.");
        if (!this.editable(path)) {
          throw new OxFunctionError("permission_denied", "This app file is read-only.", "Inspect its current contents; use trusted Settings controls for protected preferences. Do not bypass file permissions.");
        }
        if (typeof args.content !== "string") {
          throw new OxFunctionError("invalid_argument", "App configuration requires UTF-8 JSON content.", "Use the read tool, then the edit tool with valid JSON. Binary configuration writes are unsupported.");
        }
        const expected = typeof args.expected === "string" ? args.expected : this.access.revisions.get(path);
        if (expected === undefined) throw new Error("Read the app file before replacing it; prefer the edit tool");
        await this.write(path, args.content, expected, signal);
        this.access.revisions.delete(path);
        return null;
      }
      default: throw new Error("App files do not support deletion, directory creation, moves, copies, or activation");
    }
  }

  private editable(path: string) { return editable.includes(path.slice("app/".length)); }

  private actions() { return [...new Set([...Actions.builtIn, ...Object.keys(this.sources.services.actionPolicies().actions)])].sort(); }

  private action(path: string) {
    if (!path.startsWith(actionFolder)) return undefined;
    const name = path.slice(actionFolder.length);
    try {
      const action = decodeURIComponent(name.replace(/\.json$/, ""));
      if (action && action.length <= 500 && actionFilename(action) === name) return action;
    } catch (error) { if (!(error instanceof URIError)) throw error; }
    throw new Error("Use app/actions/<encodeURIComponent(action)>.json for an exact Action");
  }

  private async text(path: string, action?: string) {
    const { approve } = this.access;
    if (action) {
      await approve("ox.app.actionPolicies", purpose);
      return configurationText(this.sources.services.builtInPolicy(action));
    }
    switch (path) {
      case "app/settings.json":
        await approve("ox.app.language", purpose);
        return configurationText(this.settings());
      case "app/policy.json":
        await approve("ox.app.actionPolicies", purpose);
        return configurationText(this.sources.services.actionPolicies());
      case "app/providers.json":
        await approve("ox.provider.list", purpose);
        return configurationText(this.catalog());
      case "app/services.json": return configurationText(this.sources.services.servicePreferences());
      case "app/agents.json":
        await approve("ox.app.agents", purpose);
        return configurationText(remoteAgentConfigurationJSON(this.sources.agents().configuration));
      case "app/status.json": return this.status();
      default: return this.logs();
    }
  }

  private settings() { return { format: 1, language: this.sources.language().selection }; }

  private catalog(): Catalog {
    const model = this.sources.defaultModel();
    return { format: 2, providers: this.sources.providers.savedDefinitions(), ...model ? { defaultModel: { providerID: model.provider, modelID: model.id } } : {} };
  }

  private async status() {
    for (const action of ["ox.app.info", "ox.app.profiles", "ox.app.notifications", "ox.app.language", "ox.app.defaultModel", "ox.app.repositories", "ox.app.agents"]) await this.access.approve(action, purpose);
    const model = this.sources.defaultModel();
    const repositories = await this.sources.services.repositoryList();
    return configurationText({ ...await this.sources.status(), language: this.sources.language(), repositories, agents: this.sources.agents().appInformation,
      defaultModel: model ? { configured: true, provider: model.provider, model: { id: model.id, name: model.name },
        authentication: await this.sources.providers.status(model.provider).catch(() => "unavailable"), settingsPath: "Settings > Model" } : { configured: false } });
  }

  private async logs() {
    await this.access.approve("ox.app.logs", "Read Profile diagnostic logs");
    return LogFile.shared.read(this.sources.folder).map(line => {
      const message = LogPrivacy.text(line.msg, Infinity);
      const { launch, conversation, turn } = line;
      return JSON.stringify({ timestamp: line.ts, level: line.level, category: line.category, message: message.slice(0, 2048), truncated: message.length > 2048, launch, conversation, turn }) + "\n";
    }).join("");
  }

  private async write(path: string, content: string, expected: string, signal?: AbortSignal) {
    if (Buffer.byteLength(content) > configurationBytes) throw new Error("App configuration must be a bounded JSON object");
    let value: unknown;
    try { value = JSON.parse(content); } catch { throw new Error("App configuration must be a bounded JSON object"); }
    const unchanged = () => {
      signal?.throwIfAborted();
      const current = configurationText(path === "app/settings.json" ? this.settings() : path === "app/providers.json" ? this.catalog() : path === "app/agents.json" ? remoteAgentConfigurationJSON(this.sources.agents().configuration) : this.sources.services.servicePreferences());
      if (current !== expected) throw new OxFunctionError("file_changed", "App configuration changed after reading.", "Read the file again and rebuild the edit from its current contents.");
    };
    unchanged();
    if (path === "app/settings.json") {
      const raw = fields(value, ["format", "language"], "Unsupported app settings fields");
      if (raw.format !== 1 || typeof raw.language !== "string" || !["system", "en", "zh-Hans"].includes(raw.language)) throw new Error("Unsupported language");
      if (raw.language === this.sources.language().selection) return;
      await this.access.approve("ox.app.setLanguage", "Change Ox language", { selection: raw.language });
      unchanged();
      await this.sources.setLanguage(raw.language);
      return;
    }
    if (path === "app/services.json") {
      fields(value, ["format", "names"], "Unsupported service preference fields");
      await this.sources.services.replaceServicePreferences(servicePreferences(value), unchanged);
      return;
    }
    if (path === "app/agents.json") {
      fields(value, ["format", "agents", "defaultEndpoint"], "Unsupported agent configuration fields");
      await this.replaceAgents(value, unchanged);
      return;
    }
    await this.replaceProviders(catalog(value, this.sources.providers), unchanged);
  }

  private async replaceAgents(value: unknown, unchanged: () => void) {
    const directory = this.sources.agents();
    const raw = value as Record<string, unknown>;
    let next: RemoteAgentConfiguration;
    try {
      next = validatedRemoteAgentConfiguration(remoteAgentConfiguration({ ...raw, defaultEndpoint: raw.defaultEndpoint ?? undefined }));
    } catch (error) {
      throw new OxFunctionError("invalid_argument", error instanceof Error && error.message !== "Remote agent configuration" ? error.message : "Agent configuration needs format 1 and an agents list of name and endpoint.",
        "Use the read tool, then the edit tool; each agent needs a name and an address, and defaultEndpoint must be one of them or null.");
    }
    const current = directory.configuration;
    const added = next.agents.filter(agent => !current.agents.some(other => other.endpoint === agent.endpoint));
    const removed = current.agents.filter(agent => !next.agents.some(other => other.endpoint === agent.endpoint));
    const nameOf = (configuration: RemoteAgentConfiguration, endpoint?: string) => configuration.agents.find(agent => agent.endpoint === endpoint)?.name;
    const moved = next.defaultEndpoint !== current.defaultEndpoint;
    const models = next.agents.filter(agent => {
      const before = current.agents.find(other => other.endpoint === agent.endpoint);
      return before && JSON.stringify(before.model) !== JSON.stringify(agent.model);
    });
    const renamed = next.agents.some(agent => current.agents.some(other => other.endpoint === agent.endpoint && other.name !== agent.name));
    const lines = [...added.map(agent => `Add ${agent.name} at ${agent.endpoint}`), ...removed.map(agent => `Remove ${agent.name}`),
      ...moved ? [`Default: ${nameOf(next, next.defaultEndpoint) ?? "this device"}`] : [],
      ...models.map(agent => `${agent.name} default model: ${agent.model ? `${agent.model.provider}/${agent.model.id}` : "agent's own"}`),
      ...!added.length && !removed.length && !moved && !models.length && renamed ? ["Rename agents"] : []];
    if (!lines.length) return;
    await this.access.approve("ox.app.setAgents", lines.join("\n"), { added: added.map(agent => ({ name: agent.name, endpoint: agent.endpoint })), removed: removed.map(agent => agent.name),
      default: moved ? nameOf(next, next.defaultEndpoint) ?? null : undefined });
    unchanged();
    directory.replace(next);
  }

  private async replaceProviders(next: Catalog, unchanged: () => void) {
    const { providers } = this.sources;
    const current = this.catalog();
    const removed = current.providers.filter(item => !next.providers.some(other => other.id === item.id));
    const changed = next.providers.filter(item => !current.providers.some(other => isDeepStrictEqual(other, item)));
    const selection = next.defaultModel;
    const moved = !isDeepStrictEqual(selection, current.defaultModel);
    if (moved && (removed.length || changed.length)) throw new Error("Edit provider definitions and the default model in separate writes");
    if (moved && !selection) throw new Error("Choose a default model instead of removing it");
    const model = moved && selection ? providers.require({ provider: selection.providerID, id: selection.modelID }) : undefined;
    if (removed.length) await this.access.approve("ox.provider.delete", "Remove provider definitions", { providers: removed.map(item => item.id) });
    if (changed.length) await this.access.approve("ox.provider.save", ["Update provider definitions", ...changed.map(({ url }) => `Server: ${new URL(url).origin}`)].join("\n"), { providers: changed });
    if (model) await this.access.approve("ox.app.setDefaultModel", "Change default model", selection);
    unchanged();
    for (const item of removed) await providers.remove(item.id);
    for (const item of changed) await providers.save(item);
    if (model) await this.sources.setDefaultModel({ provider: model.provider, id: model.id, name: model.name, reasoning: model.reasoning });
  }
}
