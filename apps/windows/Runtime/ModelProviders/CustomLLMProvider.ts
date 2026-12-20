import { isIP } from "node:net";
import { Log } from "../../Diagnostics/Logging";
import type { DefinitionModel } from "./ProviderDefinition";

export type CustomLLMProvider = { id: string; name: string; url: string; model?: string; reasoning?: boolean; models?: DefinitionModel[] };

const localIPv4 = /^(?:127|10)\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;

export function localHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) === 4) return localIPv4.test(host);
  if (isIP(host) === 6) return host === "::1" || /^f[cd]|^fe[89ab]/.test(host);
  return !host.includes(".") || /\.(?:local|lan|internal|home\.arpa|localhost)$/.test(host);
}

export function providerAddress(value: string) {
  const url = URL.canParse(value.trim()) ? new URL(value.trim()) : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Enter an HTTP or HTTPS server address.");
  if (url.protocol === "http:" && !localHost(url.hostname)) throw new Error("Use HTTPS, or an HTTP address on this PC or your local network.");
  return url;
}

export function normalizedBaseURL(value: string) {
  const url = providerAddress(value);
  url.search = "";
  url.hash = "";
  url.pathname = "/" + (url.pathname.replace(/^\/+|\/+$/g, "") || "v1");
  return url.href;
}

type ListedModel = { id?: unknown; name?: unknown; context_length?: unknown; supported_parameters?: unknown;
  top_provider?: { max_completion_tokens?: unknown }; architecture?: { input_modalities?: unknown } };

const positive = (value: unknown, fallback: number) => typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;

export async function discoverCustomModels(baseURL: string, key: string): Promise<DefinitionModel[]> {
  const url = baseURL + "/models";
  Log.network.info(`CustomLLMProvider.models GET ${new URL(url).origin}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: key.trim() ? "error" : "follow",
    headers: { Accept: "application/json", ...key.trim() ? { Authorization: "Bearer " + key.trim() } : {} } })
    .catch((error: Error) => { throw new Error(error.name === "TimeoutError" ? "The server took too long to answer." : "Ox couldn't reach the server. Check the address and that the server is running."); });
  if (!response.ok) {
    const message = (await response.text().catch(() => "")).trim().slice(0, 500);
    Log.network.error(`CustomLLMProvider.models failed status=${response.status} bodyChars=${message.length}`);
    throw new Error(message ? `HTTP ${response.status}: ${message}` : `The server returned HTTP ${response.status}.`);
  }
  const body = await response.json().catch(() => undefined) as { data?: unknown } | undefined;
  if (!Array.isArray(body?.data)) throw new Error("The server returned an invalid models response.");
  const found = new Map<string, DefinitionModel>();
  for (const entry of body.data as ListedModel[]) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id || found.has(id) || Array.isArray(entry.supported_parameters) && !entry.supported_parameters.includes("tools")) continue;
    const contextTokens = positive(entry.context_length, 32768);
    const input = entry.architecture?.input_modalities;
    found.set(id, { id, name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id, contextTokens,
      outputTokens: Math.min(positive(entry.top_provider?.max_completion_tokens, 4096), contextTokens),
      input: Array.isArray(input) && input.includes("image") ? ["text", "image"] : ["text"] });
  }
  const models = [...found.values()].sort((a, b) => a.id < b.id ? -1 : 1);
  if (!models.length) throw new Error("The server did not report any models that support tools.");
  Log.network.info(`CustomLLMProvider.models ok count=${models.length}`);
  return models;
}
