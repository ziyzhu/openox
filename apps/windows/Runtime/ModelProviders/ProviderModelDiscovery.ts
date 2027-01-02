import { jsonWrite, readJson } from "../Storage/StorageRoot";
import { Log, errorText } from "../../Diagnostics/Logging";
import { nativeProviders, type DefinitionModel, type ModelDiscovery } from "./ProviderDefinition";

type Entry = Record<string, unknown>;
type SavedCatalog = { etag?: string; fetchedAt: number; catalogs: Record<string, DefinitionModel[]> };

const contextKeys = ["context_window", "context_length", "inputTokenLimit", "max_input_tokens", "top_provider.context_length",
  "capabilities.limits.max_context_window_tokens"];
const outputKeys = ["max_output_tokens", "outputTokenLimit", "top_provider.max_completion_tokens", "capabilities.limits.max_output_tokens"];
const nameKeys = ["display_name", "displayName", "name"];

const value = (entry: Entry, path: string) => path.split(".").reduce<unknown>((current, key) =>
  current && typeof current === "object" ? (current as Entry)[key] : undefined, entry);
const integer = (entry: Entry, paths: string[]) => paths.map(path => value(entry, path))
  .find((item): item is number => typeof item === "number" && Number.isInteger(item) && item > 0);
const strings = (entry: Entry, path: string) => {
  const found = value(entry, path);
  return Array.isArray(found) ? found.filter((item): item is string => typeof item === "string") : undefined;
};

const matches = (pattern: string, id: string) =>
  new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".") + "$").test(id);

function toolSupport(entry: Entry) {
  const parameters = strings(entry, "supported_parameters");
  if (parameters) return parameters.includes("tools");
  const reported = value(entry, "features.tools.function_calling") ?? value(entry, "capabilities.supports.tool_calls");
  return typeof reported === "boolean" ? reported : undefined;
}

const modalities = (input: string[]) => ["text", "image", "audio", "video"].filter(kind => kind === "text" || input.includes(kind));

function listed(entry: Entry) {
  if (entry.visibility === "hide" || entry.status === "Shutdown" || entry.model_picker_enabled === false || value(entry, "policy.state") === "disabled") return false;
  return strings(entry, "supportedGenerationMethods")?.includes("generateContent") ?? true;
}

function model(entry: Entry, discovery: ModelDiscovery, known: ReadonlyMap<string, DefinitionModel>): DefinitionModel[] {
  const raw = discovery.format === "gemini" ? entry.name : entry.id;
  const id = typeof raw === "string" ? discovery.format === "gemini" ? raw.replace(/^models\//, "") : raw : "";
  const rules = discovery.rules?.filter(rule => matches(rule.match, id)) ?? [];
  if (!id || !listed(entry) || rules.some(rule => rule.exclude)) return [];
  const catalog = known.get(id);
  if (!(toolSupport(entry) ?? (!!catalog || discovery.format === "anthropic"))) return [];
  const input = strings(entry, "input_modalities") ?? strings(entry, "architecture.input_modalities") ?? catalog?.input ?? ["text"];
  const output = strings(entry, "output_modalities") ?? strings(entry, "architecture.output_modalities") ?? ["text"];
  const cap = rules.find(rule => rule.outputTokens)?.outputTokens;
  const contextTokens = integer(entry, contextKeys) ?? catalog?.contextTokens;
  const limit = integer(entry, outputKeys) ?? catalog?.outputTokens ?? cap;
  if (!input.includes("text") || !output.includes("text") || !contextTokens || !limit) return [];
  const name = catalog?.name ?? nameKeys.map(key => entry[key]).find((item): item is string => typeof item === "string" && !!item) ?? id;
  return [{ id, name, contextTokens, outputTokens: Math.min(limit, cap ?? limit, contextTokens), input: modalities(input),
    reasoningEfforts: strings(entry, "reasoning_efforts.valid_efforts") ?? strings(entry, "effort.supported_levels") ?? catalog?.reasoningEfforts ?? [] }];
}

export async function discoverModels(url: string, headers: Record<string, string>, discovery: ModelDiscovery, known: DefinitionModel[]) {
  const address = new URL(url.replace(/\/+$/, "") + "/models");
  if (discovery.format === "gemini") address.searchParams.set("pageSize", "1000");
  if (discovery.format === "anthropic") address.searchParams.set("limit", "1000");
  const response = await fetch(address, { signal: AbortSignal.timeout(30000), redirect: "error", headers: { ...headers, Accept: "application/json" } });
  if (!response.ok) throw new Error(`The provider's model list returned HTTP ${response.status}`);
  const body = await response.json().catch(() => undefined) as Entry | undefined;
  const entries = body?.[discovery.format === "gemini" ? "models" : "data"];
  if (!Array.isArray(entries)) throw new Error("The provider returned a malformed model list");
  const index = new Map(known.map(item => [item.id, item]));
  return [...new Map((entries as Entry[]).flatMap(entry => model(entry, discovery, index)).map(item => [item.id, item])).values()];
}

function catalogModel(id: string, entry: Entry): DefinitionModel[] {
  if (entry.tool_call !== true || typeof entry.status === "string" && entry.status !== "active") return [];
  const input = strings(entry, "modalities.input") ?? [];
  const contextTokens = integer(entry, ["limit.context"]);
  const output = integer(entry, ["limit.output"]);
  if (!input.includes("text") || !strings(entry, "modalities.output")?.includes("text") || !contextTokens || !output) return [];
  const options = Array.isArray(entry.reasoning_options) ? entry.reasoning_options as Entry[] : [];
  return [{ id, name: typeof entry.name === "string" && entry.name ? entry.name : id, contextTokens, outputTokens: Math.min(output, contextTokens),
    input: modalities(input),
    reasoningEfforts: options.filter(option => option.type === "effort").flatMap(option => strings(option, "values") ?? []) }];
}

export class ProviderModelCatalog {
  private static readonly source = "https://models.dev/catalog.json";
  private static readonly interval = 12 * 60 * 60 * 1000;
  private static readonly names = [...new Set(nativeProviders.flatMap(item => item.discovery?.catalog ?? []))];
  private saved?: SavedCatalog;
  private pending?: Promise<void>;

  constructor(private readonly path: string) {}

  async models(name: string | undefined) {
    if (!name) return [];
    this.saved ??= await readJson<SavedCatalog>(this.path, { fetchedAt: 0, catalogs: {} });
    if (Date.now() - this.saved.fetchedAt > ProviderModelCatalog.interval || !this.saved.catalogs[name]) {
      await (this.pending ??= this.fetch(this.saved).catch(error => Log.agent.warning(`ProviderRegistry.modelCatalog error=${errorText(error)}`))
        .finally(() => { this.pending = undefined; }));
    }
    return this.saved.catalogs[name] ?? [];
  }

  private async fetch(cached: SavedCatalog) {
    const covered = ProviderModelCatalog.names.every(name => cached.catalogs[name]);
    const response = await fetch(ProviderModelCatalog.source, { signal: AbortSignal.timeout(60000),
      headers: { Accept: "application/json", ...covered && cached.etag ? { "If-None-Match": cached.etag } : {} } });
    Log.network.info(`ProviderModelCatalog.fetch status=${response.status}`);
    if (response.status === 304) this.saved = { ...cached, fetchedAt: Date.now() };
    else {
      if (!response.ok) throw new Error(`The model catalog returned HTTP ${response.status}`);
      const providers = ((await response.json()) as { providers?: Record<string, { models?: Record<string, Entry> }> }).providers;
      if (!providers) throw new Error("The model catalog is malformed");
      this.saved = { etag: response.headers.get("etag") ?? undefined, fetchedAt: Date.now(), catalogs: Object.fromEntries(ProviderModelCatalog.names.map(name =>
        [name, Object.entries(providers[name]?.models ?? {}).flatMap(([id, entry]) => catalogModel(id, entry)).sort((a, b) => a.id < b.id ? -1 : 1)])) };
    }
    await jsonWrite(this.path, this.saved);
  }
}
