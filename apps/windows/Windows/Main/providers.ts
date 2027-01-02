import { createProvider, type AuthInteraction, type Credential, type CredentialStore, type Model, type Provider } from "@earendil-works/pi-ai";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";
import { registerLazyBedrockProvider } from "@earendil-works/pi-ai/lazy-bedrock-provider";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { MockLLMClient } from "../../Runtime/Agent/LLM/Providers/MockLLMClient";
import { stream, streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { stream as responses, streamSimple as simpleResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { chatGPTAccountBinding, chatGPTAccountHeader, chatGPTConnected, chatGPTOAuth, chatGPTRegistration } from "../../Runtime/Agent/LLM/Providers/ChatGPT/ChatGPTOAuth";
import providerSchema from "../../../shared/Runtime/ModelProviders/provider-definition.schema.json" with { type: "json" };
import { validateAgainstSchema } from "@openox/protocol/manifest";
import { app, safeStorage } from "electron";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { jsonWrite, readJson } from "../../Runtime/Storage/StorageRoot";
import { responsesSocket, resumeSocket } from "./responses-socket";
import { addAbortListener } from "node:events";
import { Log, errorText, errorType } from "../../Diagnostics/Logging";
import type { ActionPolicy, ModelChoice, ProviderChoice, SecretInfo, SecretType, Thinking } from "../Shared/contracts";
import { Secret } from "../../Runtime/Credentials/Secret";
import { discoverCustomModels, normalizedBaseURL, providerAddress, type CustomLLMProvider } from "../../Runtime/ModelProviders/CustomLLMProvider";
import { ProviderModelCatalog, discoverModels } from "../../Runtime/ModelProviders/ProviderModelDiscovery";
import { chatGPTModel, chatGPTModels, chatGPTThinking, libraryID, modelChoice, nativeProvider, nativeProviders, providerBase, retiredChatGPTModel, thinkingMap, useLiveChatGPTModels, useSavedChatGPTModels, type DefinitionModel, type NativeProvider } from "../../Runtime/ModelProviders/ProviderDefinition";

export { modelChoice };
import type { StoredInput } from "../../Runtime/Conversations/UserInputRequest";

export type ProviderDefinition = NativeProvider["definition"];
type Discovered = Record<string, { fetchedAt: number; models: DefinitionModel[] }>;
registerLazyOAuthFlows();
registerLazyBedrockProvider();

const primary = ["chatgpt", "openai-codex", "openai", "anthropic", "google", "github-copilot", "deepseek", "openrouter", "xai", "mistral", "groq", "amazon-bedrock"];
const providerIcons = new Map(nativeProviders.flatMap(({ presentation }) => {
  const brand = presentation.iconURL?.match(/model-providers\/([^/]+)\//)?.[1];
  return brand ? [[brand, presentation.iconURL!] as const] : [];
}));
const iconBrands: Record<string, string> = { chatgpt: "openai", google: "gemini", "google-vertex": "gemini", moonshotai: "kimi", "moonshotai-cn": "kimi" };
const providerIcon = (id: string) => {
  const native = nativeProvider(id)?.presentation.iconURL;
  if (native) return native;
  const brand = iconBrands[id] ?? [...providerIcons.keys()].find(name => id === name || id.startsWith(name + "-"));
  return brand && providerIcons.get(brand);
};
const plans: Record<string, string> = { "github-copilot": "Subscription", xai: "SuperGrok" };
const shared = (a: string, b: string) => { let length = 0; while (length < a.length && a[length] === b[length]) length++; return length; };
const nearest = (id: string, models: readonly Model<string>[]) => models.reduce<Model<string> | undefined>((best, model) => !best || shared(id, model.id) > shared(id, best.id) ? model : best, undefined);
const chatGPT = nativeProviders.find(item => item.definition.id === "chatgpt")!.definition;
type ResponsesPayload = NonNullable<NonNullable<Parameters<typeof responses>[2]>["onPayload"]>;

function chatGPTPayload(id: string, next?: ResponsesPayload, session?: string, noCache = false): ResponsesPayload {
  return async (payload, model) => {
    const definition = chatGPTModel(id);
    const request: Record<string, unknown> = { ...(payload as Record<string, unknown>),
      model: definition?.wireID ?? id, stream: true, store: false, parallel_tool_calls: true };
    for (const field of ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "multi_agent",
      "prompt", "prompt_cache_options", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation",
      "user", "previous_response_id"]) delete request[field];
    const input = request.input as { type?: string; role?: string; content?: string }[];
    const instruction = input[0];
    const hasInstructions = (instruction?.role === "developer" || instruction?.role === "system") && typeof instruction.content === "string";
    if (hasInstructions) request.instructions = instruction.content;
    request.input = (hasInstructions ? input.slice(1) : input).map(item => item.type === "function_call" || item.type === "function_call_output" ? { ...item, namespace: "ox" } : item);
    const tools = Array.isArray(request.tools) ? request.tools : [];
    request.tools = tools.length ? [{ type: "namespace", name: "ox", description: "Ox tools", tools }] : [];
    request.tool_choice ??= "auto";
    const cached = typeof request.prompt_cache_key === "string";
    if (!cached && !noCache) request.prompt_cache_key = (session ?? createHash("sha256").update(JSON.stringify([request.model, request.instructions ?? "", request.tools])).digest("hex")).slice(0, 64);
    Log.network.info(`chatgpt.request model=${String(request.model)} cacheKey=${cached ? "library" : session ? "session" : "prompt"} inputItems=${(request.input as unknown[]).length}`);
    request.include = [...new Set([...(Array.isArray(request.include) ? request.include : []), "reasoning.encrypted_content"])];
    if (definition?.options?.serviceTier) Object.assign(request, { service_tier: definition.options.serviceTier });
    const levels = chatGPTThinking(id);
    const reasoning = (request.reasoning ?? { effort: "none" }) as { effort: string; summary?: string };
    if (levels && !levels.includes(reasoning.effort === "none" ? "off" : reasoning.effort as Thinking)) {
      reasoning.effort = levels.includes("off") ? "none" : levels[0]!;
    }
    request.reasoning = reasoning.effort === "none" ? { effort: "none" } : { ...reasoning, summary: reasoning.summary ?? "auto" };
    return await next?.(request, model) ?? request;
  };
}

const modelListInterval = 12 * 60 * 60 * 1000;
type ListedChatGPTModel = { slug?: string; display_name?: string; visibility?: string; context_window?: number; max_output_tokens?: number;
  input_modalities?: string[]; supported_reasoning_levels?: { effort?: string }[] };

function listedChatGPTModel(entry: ListedChatGPTModel): DefinitionModel[] {
  if (typeof entry.slug !== "string" || !entry.slug || entry.visibility !== "list") return [];
  const known = chatGPTModel(entry.slug);
  const efforts = entry.supported_reasoning_levels?.flatMap(level => typeof level.effort === "string" ? [level.effort] : []);
  return [{ id: entry.slug, name: entry.display_name || known?.name || entry.slug, contextTokens: entry.context_window || known?.contextTokens || 272000,
    outputTokens: Math.min(entry.max_output_tokens || 16384, 16384), input: entry.input_modalities ?? known?.input ?? ["text", "image"],
    reasoningEfforts: efforts ?? known?.reasoningEfforts ?? [] }];
}

type NamedSecret = { name: string; fields: Record<string, string>; serviceID?: string; destination?: string; access?: Record<string, ActionPolicy> };
const ownedBy = (secret: NamedSecret | undefined, serviceID: string, destination: string) =>
  secret?.serviceID === serviceID && (secret.destination === undefined ? Secret.within(serviceID, destination) : secret.destination === destination);

export class Vault implements CredentialStore {
  private tail: Promise<unknown> = Promise.resolve();
  private chatGPTSignOuts = 0;
  constructor(private path: string, private smoke = false, private deviceChatGPT?: Vault) {
    if (smoke && process.platform === "linux") safeStorage.setUsePlainTextEncryption(true);
  }
  private records() { return readJson<Record<string, string>>(this.path, {}); }
  private async encode(value: unknown) {
    if (!await safeStorage.isAsyncEncryptionAvailable() || (!this.smoke && process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) throw new Error("The operating system credential store is unavailable");
    return (await safeStorage.encryptStringAsync(JSON.stringify(value))).toString("base64");
  }
  private async decode<T>(value: string | undefined): Promise<T | undefined> {
    return value ? JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(value, "base64"))).result) as T : undefined;
  }
  private mutate<T>(body: (records: Record<string, string>) => Promise<T>, check?: () => void) {
    const next = this.tail.then(async () => {
      const records = await this.records();
      const result = await body(records);
      await jsonWrite(this.path, records, check);
      return result;
    });
    this.tail = next.catch(() => {});
    return next;
  }
  async migrateChatGPT() {
    if (!this.deviceChatGPT) return;
    const key = "provider:chatgpt";
    const saved = (await this.records())[key];
    const legacy = await this.decode<Credential>(saved);
    if (legacy?.type !== "oauth" || !chatGPTRegistration(legacy)) return;
    let adopted = false;
    await this.deviceChatGPT.modify("chatgpt", async current => {
      adopted = current === undefined || JSON.stringify(current) === JSON.stringify(legacy);
      return current === undefined ? legacy : undefined;
    });
    if (adopted) await this.mutate(async records => { if (records[key] === saved) delete records[key]; });
  }
  async read(id: string): Promise<Credential | undefined> {
    if (id === "chatgpt" && this.deviceChatGPT) return this.deviceChatGPT.read(id);
    if (id === "chatgpt") await this.tail;
    return this.decode<Credential>((await this.records())["provider:" + id]);
  }
  get chatGPTGeneration(): number { return this.deviceChatGPT?.chatGPTGeneration ?? this.chatGPTSignOuts; }
  beginChatGPTSignOut(): void {
    if (this.deviceChatGPT) this.deviceChatGPT.beginChatGPTSignOut();
    else this.chatGPTSignOuts++;
  }
  async list() {
    const providers: { providerId: string; type: Credential["type"] }[] = [];
    for (const [name, value] of Object.entries(await this.records())) {
      if (name.startsWith("provider:") && (!this.deviceChatGPT || name !== "provider:chatgpt")) providers.push({ providerId: name.slice(9), type: (await this.decode<Credential>(value))!.type });
    }
    const account = await this.deviceChatGPT?.read("chatgpt");
    if (account) providers.push({ providerId: "chatgpt", type: account.type });
    return providers;
  }
  modify(id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: Parameters<CredentialStore["modify"]>[2]): Promise<Credential | undefined> {
    if (id === "chatgpt" && this.deviceChatGPT) return this.deviceChatGPT.modify(id, fn, options);
    const check = () => options?.signal?.throwIfAborted();
    return this.mutate(async records => {
      check();
      const name = "provider:" + id;
      const current = await this.decode<Credential>(records[name]);
      const value = await fn(current);
      if (value) records[name] = await this.encode(value);
      return value ?? current;
    }, check);
  }
  async delete(id: string): Promise<void> {
    if (id === "chatgpt" && this.deviceChatGPT) return this.deviceChatGPT.delete(id);
    await this.mutate(async records => { delete records["provider:" + id]; });
  }
  async serviceKey(id: string) {
    await this.tail;
    return this.decode<string>((await this.records())["service:" + id]);
  }
  async updateMCPKeys(stable: string, legacy: readonly string[], preferred: string | undefined, clear: boolean, check: () => void, oauthOnly = false) {
    const namespaces = oauthOnly ? ["service:mcp-oauth:"] : ["service:", "service:mcp-oauth:"];
    await this.tail;
    const existing = await this.records();
    check();
    if (!namespaces.some(prefix => [...legacy, ...(clear ? [stable] : [])].some(key => Object.hasOwn(existing, prefix + key)))) return;
    const removed = new Map<string, string>();
    await this.mutate(async records => {
      const migrate = !clear && !namespaces.some(prefix => Object.hasOwn(records, prefix + stable)) ? preferred : undefined;
      for (const prefix of namespaces) {
        if (migrate && Object.hasOwn(records, prefix + migrate)) records[prefix + stable] = records[prefix + migrate]!;
        for (const alias of clear ? [stable, ...legacy] : legacy) {
          const entry = prefix + alias;
          if (clear && Object.hasOwn(records, entry)) removed.set(entry, records[entry]!);
          delete records[entry];
        }
      }
    }, check);
    if (removed.size) return () => this.mutate(async records => {
      for (const [key, value] of removed) if (!Object.hasOwn(records, key)) records[key] = value;
    });
  }
  async saveServiceKey(id: string, key: string, options?: { check?: () => void; exact?: boolean }) {
    const value = options?.exact ? key : key.trim();
    if (/[\r\n]/.test(value)) throw new Error("Enter a single-line service credential.");
    await this.mutate(async records => {
      if (value) records["service:" + id] = await this.encode(value);
      else delete records["service:" + id];
    }, options?.check);
  }
  async modifyServiceKey(id: string, update: (current?: string) => string, check?: () => void) {
    await this.mutate(async records => {
      const key = update(await this.decode<string>(records["service:" + id]));
      if (key.trim()) records["service:" + id] = await this.encode(key.trim());
      else delete records["service:" + id];
    }, check);
  }
  async saveSecret(id: string, value: Pick<NamedSecret, "name" | "fields" | "serviceID">) {
    return this.mutate(async records => {
      const key = "secret:" + id;
      const previous = await this.decode<NamedSecret>(records[key]);
      if (previous && (value.serviceID !== undefined && value.serviceID !== previous.serviceID ||
        JSON.stringify(Object.keys(previous.fields).sort()) !== JSON.stringify(Object.keys(value.fields).sort()))) {
        throw new Error("A secret with this key already exists for something else. Choose another key.");
      }
      records[key] = await this.encode({ ...previous, ...value, serviceID: value.serviceID ?? previous?.serviceID });
    });
  }

  removeSecret(id: string) { return this.mutate(async records => { delete records["secret:" + id]; }); }

  private changeSecret(id: string, change: (secret: NamedSecret) => NamedSecret) {
    return this.mutate(async records => {
      const secret = await this.decode<NamedSecret>(records["secret:" + id]);
      if (!secret) throw new Error("Secret entry was not found");
      records["secret:" + id] = await this.encode(change(secret));
    });
  }

  updateSecret(id: string, fields: Record<string, string>) {
    return this.changeSecret(id, secret => {
      const type = Secret.type(Object.keys(secret.fields));
      if (!type) throw new Error("Choose what kind of secret this is first");
      return { ...secret, fields: Secret.values(type, fields) };
    });
  }

  mapSecret(id: string, type: SecretType, mapping: Record<string, string>) {
    return this.changeSecret(id, secret => ({ ...secret,
      fields: Secret.values(type, Object.fromEntries(Secret.fields(type).map(field => [field, secret.fields[mapping[field] ?? ""] ?? ""]))) }));
  }

  setSecretAccess(id: string, consumer: string, policy: ActionPolicy | "inherit") {
    return this.changeSecret(id, secret => {
      const { [consumer]: _previous, ...access } = secret.access ?? {};
      return { ...secret, access: policy === "inherit" ? access : { ...access, [consumer]: policy } };
    });
  }

  private async namedSecret(id: string) {
    await this.tail;
    return this.decode<NamedSecret>((await this.records())["secret:" + id]);
  }

  async secretFields(id: string) {
    const secret = await this.namedSecret(id);
    if (!secret) throw new Error("Secret entry was not found");
    return secret.fields;
  }

  async secretPolicy(id: string, serviceID: string, action: string): Promise<ActionPolicy> {
    const access = (await this.namedSecret(id))?.access ?? {};
    return access[`${serviceID}:${action}`] ?? access[serviceID] ?? "ask";
  }

  async secretOwner(id: string) {
    await this.tail;
    return (await this.decode<NamedSecret>((await this.records())["secret:" + id]))?.serviceID;
  }

  async saveServiceSecrets(groups: StoredInput[], check: () => void) {
    return this.mutate(async records => {
      check();
      for (const group of groups) {
        const key = "secret:" + group.key;
        const existing = await this.decode<NamedSecret>(records[key]);
        if (existing?.serviceID && existing.serviceID !== group.serviceID) throw new Error("The chosen secret belongs to another service.");
        if (existing?.serviceID && JSON.stringify(Object.keys(existing.fields).sort()) !== JSON.stringify(Object.keys(group.fields).sort())) {
          throw new Error("An existing service secret must keep its field names.");
        }
        records[key] = await this.encode({ access: existing?.access, name: group.displayName ?? existing?.name ?? group.key, fields: group.fields, serviceID: group.serviceID, destination: group.destination });
      }
    }, check);
  }

  async serviceSecretField(id: string, serviceID: string, destination: string, field?: string) {
    await this.tail;
    const secret = await this.decode<NamedSecret>((await this.records())["secret:" + id]);
    if (!secret || !ownedBy(secret, serviceID, destination) || field !== undefined && !Object.hasOwn(secret.fields, field)) throw new Error("This secret is unavailable to the current action.");
    return field === undefined ? secret.fields : secret.fields[field]!;
  }

  async serviceSecrets(serviceID: string, destination: string) {
    await this.tail;
    const secrets: { key: string; displayName: string; serviceID: string; type: "apiKey" | "token" | "account" }[] = [];
    for (const [key, value] of Object.entries(await this.records())) {
      if (!key.startsWith("secret:")) continue;
      const secret = await this.decode<NamedSecret>(value);
      if (!secret || !ownedBy(secret, serviceID, destination)) continue;
      const type = Secret.type(Object.keys(secret.fields));
      if (type) secrets.push({ key: key.slice(7), displayName: secret.name, serviceID, type });
    }
    return secrets;
  }
  async secrets() {
    const secrets: SecretInfo[] = [];
    for (const [key, value] of Object.entries(await this.records())) {
      if (!key.startsWith("secret:")) continue;
      const id = key.slice("secret:".length);
      const secret = await this.decode<NamedSecret>(value).catch(error => {
        Log.app.warning(`Secret.read failed key=${id} error=${errorText(error)}`);
        return undefined;
      });
      const fields = Object.keys(secret?.fields ?? {});
      secrets.push({ id, name: secret?.name ?? id, fields, available: !!secret, type: Secret.type(fields), serviceID: secret?.serviceID, access: secret?.access ?? {} });
    }
    return secrets.sort((a, b) => a.name.localeCompare(b.name));
  }
}

export class Providers {
  readonly vault: Vault;
  readonly models;
  private customPath;
  private custom: CustomLLMProvider[] = [];
  private readonly native = new Map<string, NativeProvider>();
  private discovered: Discovered = {};
  private discoveryChecked = new Map<string, number>();
  private readonly discoveredPath;
  private readonly catalog;
  private definitionsPath;
  private saved: Record<string, ProviderDefinition> = {};
  private bases = new Map<string, Provider>();
  private added = new Set<string>();
  private refreshing = new Map<string, Promise<unknown>>();
  private chatGPTAccount;
  private chatGPTModelsPath;
  private chatGPTModelsChecked = 0;
  constructor(folder: string, private deviceID: string, smoke = false, private chatGPTFixture?: typeof fetch, deviceChatGPT?: Vault) {
    this.vault = new Vault(join(folder, "credentials.json"), smoke, deviceChatGPT);
    this.models = builtinModels({ credentials: this.vault });
    const resolveAuth = this.models.getAuth.bind(this.models);
    this.models.getAuth = async (target, options) => {
      const resolve = () => typeof target === "string" ? resolveAuth(target, options) : resolveAuth(target, options);
      if ((typeof target === "string" ? target : target.provider) !== "chatgpt") return resolve();
      const generation = this.vault.chatGPTGeneration;
      const account = chatGPTRegistration(await this.vault.read("chatgpt"));
      options?.signal?.throwIfAborted();
      const result = await resolve();
      if (result && (!account || this.vault.chatGPTGeneration !== generation ||
          result.auth.headers?.[chatGPTAccountHeader] !== chatGPTAccountBinding(account))) {
        throw new Error("The ChatGPT account changed before the request. Try again.");
      }
      return result;
    };
    this.chatGPTAccount = chatGPTOAuth(async () => {
      const credential = await this.vault.read("chatgpt");
      return credential?.type === "oauth" ? credential : undefined;
    }, chatGPTFixture);
    if (smoke || !app.isPackaged) this.models.setProvider(MockLLMClient.provider());
    const openAI = this.models.getProvider("openai");
    if (openAI) this.models.setProvider({ ...openAI, auth: { apiKey: openAI.auth.apiKey } });
    const chatGPTProvider = createProvider<"openai-responses">({
      id: "chatgpt", name: chatGPT.name, baseUrl: chatGPT.url, auth: { oauth: this.chatGPTAccount.auth },
      models: [],
      api: {
        stream: (model, context, options) => responses(model as Model<"openai-responses">, context, { ...options, ...this.chatGPTOptions(model.id, options) }),
        streamSimple: (model, context, options) => simpleResponses(model as Model<"openai-responses">, context, { ...options, ...this.chatGPTOptions(model.id, options) }),
      },
    });
    this.models.setProvider({ ...chatGPTProvider, getAllModels: undefined, getModels: () => chatGPTModels().map(model => ({
      id: model.id, name: model.name, provider: "chatgpt", baseUrl: chatGPT.url, api: "openai-responses" as const,
      reasoning: !!model.reasoningEfforts?.some(level => level !== "none"),
      input: model.input?.includes("image") ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: model.contextTokens ?? 272000, maxTokens: model.outputTokens ?? 16384,
    })) });
    this.chatGPTModelsPath = join(folder, "chatgpt-models.json");
    this.customPath = join(folder, "model-providers.json");
    this.discoveredPath = join(folder, "discovered-models.json");
    this.catalog = new ProviderModelCatalog(join(folder, "model-catalog.json"));
    this.definitionsPath = join(folder, "provider-definitions.json");
  }

  private chatGPTOptions(id: string, options?: Parameters<typeof responses>[2]) {
    const session = options?.sessionId;
    const request = options?.fetch ?? this.chatGPTFixture ?? fetch;
    return { onPayload: chatGPTPayload(id, options?.onPayload, options?.sessionId, options?.cacheRetention === "none"),
      headers: { Accept: "text/event-stream", ...(session ? { "x-session-id": session } : {}), ...options?.headers },
      fetch: Object.assign(async (...[input, init]: Parameters<typeof fetch>) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : options?.signal);
        signal?.throwIfAborted();
        const generation = this.vault.chatGPTGeneration;
        const pinned = options?.headers?.[chatGPTAccountHeader];
        const active = await this.vault.read("chatgpt");
        const sameAccount = (credential: Credential | undefined) => {
          const registration = chatGPTRegistration(credential);
          return !!registration && !!pinned && this.vault.chatGPTGeneration === generation && chatGPTAccountBinding(registration) === pinned;
        };
        if (active?.type !== "oauth" || !chatGPTConnected(active) || !sameAccount(active)) {
          throw new Error("The ChatGPT account changed before the request. Try again.");
        }
        signal?.throwIfAborted();
        const send = (target: typeof input, access: string) => {
          const headers = new Headers(init?.headers ?? (target instanceof Request ? target.headers : undefined));
          headers.delete(chatGPTAccountHeader);
          headers.set("Authorization", "Bearer " + access);
          return request(target, { ...init, headers });
        };
        const socket = async (access: string) => {
          if (!session || options?.cacheRetention === "none" || !pinned || this.chatGPTFixture || options?.fetch || typeof init?.body !== "string" || (init.method ?? "GET").toUpperCase() !== "POST") return undefined;
          const headers = new Headers(init.headers);
          for (const name of [chatGPTAccountHeader, "accept", "content-type", "content-length", "openai-beta"]) headers.delete(name);
          headers.set("Authorization", "Bearer " + access);
          headers.set("x-client-request-id", session);
          const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          return responsesSocket(target, Object.fromEntries(headers), JSON.parse(init.body), session, `${target}\n${pinned}`, signal);
        };
        const streamed = await socket(active.access);
        if (streamed) return streamed;
        const retry = input instanceof Request ? input.clone() : input;
        const response = await send(input, active.access);
        if (response.status !== 401) return response;
        signal?.throwIfAborted();
        const refresh = this.vault.modify("chatgpt", async current => {
          signal?.throwIfAborted();
          if (current?.type === "oauth" && sameAccount(current) && current.access === active.access && current.refresh) {
            return this.chatGPTAccount.auth.refresh(current, AbortSignal.timeout(15_000));
          }
        });
        const interrupted = Promise.withResolvers<never>();
        using listener = signal ? addAbortListener(signal, () => interrupted.reject(signal.reason)) : undefined;
        let credential;
        try { credential = await Promise.race([refresh, interrupted.promise]); }
        catch (error) { void response.body?.cancel().catch(() => {}); throw error; }
        if (credential?.type !== "oauth" || !sameAccount(credential) || !chatGPTConnected(credential) || credential.access === active.access) return response;
        await response.body?.cancel();
        const current = await this.vault.read("chatgpt");
        signal?.throwIfAborted();
        if (current?.type !== "oauth" || !sameAccount(current) || !chatGPTConnected(current) || current.access === active.access) {
          throw new Error("The ChatGPT account changed during the request. Try again.");
        }
        if (session) resumeSocket(session);
        return send(retry, current.access);
      }, { preconnect() {} }),
    };
  }

  async warm() {
    const started = Date.now();
    const credential = await this.vault.read("chatgpt").catch(() => undefined);
    if (credential?.type !== "oauth") return;
    const resolved = await this.models.getAuth("chatgpt").catch(() => undefined);
    await fetch(new URL(resolved?.auth.baseUrl ?? chatGPT.url).origin, { method: "HEAD", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    Log.perf.info(`Providers.warm ms=${Date.now() - started}`);
  }

  async open() {
    await this.vault.migrateChatGPT().catch(error => console.warn("provider.chatgpt.migrationFailed", {
      errorType: errorType(error),
    }));
    const listed = await readJson<{ fetchedAt: number; models: DefinitionModel[] }>(this.chatGPTModelsPath, { fetchedAt: 0, models: [] });
    useLiveChatGPTModels(listed.models);
    this.chatGPTModelsChecked = listed.fetchedAt;
    this.custom = await readJson(this.customPath, []);
    for (const custom of this.custom) this.install(custom);
    this.saved = await readJson(this.definitionsPath, {});
    this.discovered = await readJson<Discovered>(this.discoveredPath, {});
    for (const entry of nativeProviders) if (!this.models.getProvider(libraryID(entry.definition.id))) this.installNative(entry);
    for (const id of Object.keys(this.discovered)) if (!this.saved[id] && !this.native.has(id)) this.extend(id);
    for (const definition of Object.values(this.saved)) this.apply(definition);
  }

  private get keyAuth() {
    return { apiKey: { name: "API key", resolve: async ({ credential }: { credential?: Credential }) => ({ auth: credential?.type === "api_key" && credential.key ? { apiKey: credential.key } : { apiKey: "local" } }) } };
  }

  private installNative(entry: NativeProvider) {
    const { id, name, options } = entry.definition;
    const adapt = (given?: Pick<NonNullable<Parameters<typeof stream>[2]>, "headers" | "sessionId" | "onPayload">) => ({
      headers: { ...options?.headers, ...options?.cacheRouting === "x-session-id" && given?.sessionId ? { "x-session-id": given.sessionId } : {}, ...given?.headers },
      onPayload: async (payload: unknown, model: Model<string>) => {
        const body: Record<string, unknown> = { ...payload as Record<string, unknown>, ...options?.extraBody };
        if (options?.reasoningFormat === "reasoning_effort") body.reasoning_effort ??= options.reasoningEffort;
        if (!model.reasoning && options?.reasoningFormat === "disable-qwen") body.enable_thinking = false;
        if (!model.reasoning && options?.reasoningFormat === "disable-thinking") body.thinking = { type: "disabled" };
        return await given?.onPayload?.(body, model as Model<"openai-completions">) ?? body;
      } });
    this.native.set(id, entry);
    const provider = createProvider<"openai-completions">({ id, name, baseUrl: entry.definition.url, models: [],
      auth: { apiKey: { name: "API key", resolve: async ({ credential }: { credential?: Credential }) =>
        credential?.type === "api_key" && credential.key ? { auth: { apiKey: credential.key } } : undefined } },
      api: { stream: (model, context, given) => stream(model as Model<"openai-completions">, context, { ...given, ...adapt(given) }),
        streamSimple: (model, context, given) => streamSimple(model as Model<"openai-completions">, context, { ...given, ...adapt(given) }) } });
    this.models.setProvider({ ...provider, getAllModels: undefined, getModels: () => (this.discovered[id]?.models ?? []).map((model): Model<"openai-completions"> => {
      const reasoning = !!model.reasoningEfforts?.some(effort => effort !== "none");
      return { id: model.id, name: model.name, provider: id, baseUrl: providerBase(this.saved[id] ?? entry.definition), api: "openai-completions", reasoning,
        thinkingLevelMap: reasoning ? thinkingMap(model.reasoningEfforts) : undefined, input: model.input?.includes("image") ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: model.contextTokens ?? 128000, maxTokens: model.outputTokens ?? 16384,
        compat: { maxTokensField: options?.maxTokensField === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens", supportsStore: false, supportsDeveloperRole: false,
          supportsReasoningEffort: true, thinkingFormat: options?.reasoningFormat === "disable-qwen" ? "qwen" : "openai" } };
    }) });
  }

  private async discoveryAuth(id: string) {
    const entry = nativeProvider(id);
    if (!entry?.discovery || id === "chatgpt" || id === "github-copilot") return;
    const credential = await this.vault.read(id);
    if (credential?.type !== "api_key" && !(credential?.type === "oauth" && entry.definition.auth.kind === "custom")) return;
    const key = (await this.models.getAuth(id))?.auth.apiKey;
    if (!key) return;
    const header = entry.definition.auth.kind === "api-key" ? entry.definition.auth.header : undefined;
    const headers: Record<string, string> = { ...entry.definition.options?.headers, ...header ? { [header]: key } : { Authorization: "Bearer " + key },
      ...entry.discovery.format === "anthropic" ? { "anthropic-version": "2023-06-01" } : {} };
    return { entry, discovery: entry.discovery, headers };
  }

  private async discover(id: string) {
    this.discoveryChecked.set(id, Date.now());
    const access = await this.discoveryAuth(id);
    if (!access) throw new Error("Model discovery is unavailable for this provider");
    const base = providerBase(this.native.has(id) ? this.saved[id] ?? access.entry.definition : access.entry.definition);
    const models = await discoverModels(base, access.headers, access.discovery, await this.catalog.models(access.discovery.catalog));
    this.discovered = { ...this.discovered, [id]: { fetchedAt: Date.now(), models } };
    await jsonWrite(this.discoveredPath, this.discovered);
    if (!this.native.has(id)) this.extend(id);
    Log.agent.info(`ProviderRegistry.discover provider=${id} models=${models.length}`);
  }

  private async discoverIfStale(id: string) {
    const last = Math.max(this.discovered[id]?.fetchedAt ?? 0, this.discoveryChecked.get(id) ?? 0);
    if (Date.now() - last > modelListInterval) await this.refresh(id);
  }

  private install(custom: CustomLLMProvider) {
    const models: DefinitionModel[] = custom.models?.length ? custom.models : [{ id: custom.model!, name: custom.model! }];
    this.models.setProvider(createProvider({
      id: custom.id, name: custom.name, baseUrl: custom.url,
      auth: this.keyAuth,
      models: models.map((model): Model<"openai-completions"> => ({ id: model.id, name: model.name, provider: custom.id, baseUrl: custom.url, api: "openai-completions", reasoning: !!custom.reasoning,
        input: model.input?.includes("image") ? ["text", "image"] : ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: model.contextTokens ?? 128000, maxTokens: model.outputTokens ?? 16384 })),
      api: { stream, streamSimple },
    }));
  }

  async list(): Promise<ProviderChoice[]> {
    return Promise.all(this.models.getProviders().toSorted((a, b) => {
      const rank = (id: string) => primary.includes(id) ? primary.indexOf(id) : primary.length;
      return rank(a.id) - rank(b.id) || a.name.localeCompare(b.name);
    }).map(async provider => {
      const auth = await this.models.checkAuth(provider.id).catch(() => undefined);
      const credential = auth || provider.id === "chatgpt" ? await this.vault.read(provider.id).catch(() => undefined) : undefined;
      const chatgpt = provider.id === "chatgpt" && credential?.type === "oauth" ? credential : undefined;
      const account = provider.id !== "chatgpt" && credential?.type === "oauth";
      const presentation = nativeProvider(provider.id)?.presentation;
      const custom = this.custom.find(item => item.id === provider.id);
      const discoverable = !!credential && !custom && !!await this.discoveryAuth(provider.id).catch(() => undefined);
      if (discoverable) void this.discoverIfStale(provider.id);
      if (chatGPTConnected(chatgpt) && !this.chatGPTFixture && Date.now() - this.chatGPTModelsChecked > modelListInterval) void this.refresh(provider.id);
      return { id: provider.id, name: provider.name, icon: providerIcon(provider.id), configured: provider.id === "chatgpt" ? chatGPTConnected(chatgpt) : !!auth,
        accountLabel: chatGPTConnected(chatgpt) ? chatGPTRegistration(chatgpt)?.email : account ? await this.vault.serviceKey("provider-account:" + provider.id).catch(() => undefined) : undefined,
        access: chatGPTConnected(chatgpt) || account ? "account" : credential?.type === "api_key" ? "key" : undefined,
        plan: plans[provider.id], website: presentation?.website, notice: presentation?.authNotice, offer: presentation?.offer?.summary, offerPriority: presentation?.offer?.priority,
        regions: presentation?.regions ?? [/-cn(?:-|$)/.test(provider.id) ? "china" : "global"],
        subscription: presentation?.credentialKind === "subscription-key" || !!provider.auth.oauth && !provider.auth.apiKey || provider.id === "github-copilot",
        custom: custom && { url: custom.url, model: custom.model ?? custom.models?.[0]?.id ?? "", reasoning: !!custom.reasoning, hasKey: credential?.type === "api_key" },
        auth: provider.auth.oauth ? "oauth" : provider.auth.apiKey ? "key" : "ambient",
        acceptsKey: !!provider.auth.apiKey && provider.id !== "github-copilot", refreshable: provider.id === "chatgpt" || !!provider.refreshModels || discoverable || !!custom, loginLabel: provider.auth.oauth?.loginLabel,
        models: this.models.getModels(provider.id).map(modelChoice) };
    }));
  }

  require(choice: Pick<ModelChoice, "provider" | "id">) {
    const model = this.models.getModel(choice.provider, choice.id) ?? (retiredChatGPTModel(choice.id) ? this.models.getModels("chatgpt")[0] : undefined);
    if (!model) throw new Error("The selected model is unavailable");
    return model;
  }

  async reload(id: string) {
    if (!this.models.getProvider(id)) throw new Error("Model provider not found");
    const custom = this.custom.find(item => item.id === id);
    if (custom) {
      const credential = await this.vault.read(id);
      await this.saveCustom({ ...custom, models: await discoverCustomModels(custom.url, credential?.type === "api_key" ? credential.key ?? "" : "") });
    } else if (id === "chatgpt") await this.listChatGPTModels();
    else if (await this.discoveryAuth(id)) await this.discover(id);
    else await this.refresh(id);
    return this.list();
  }

  private async refresh(id: string) {
    let pending = this.refreshing.get(id);
    if (!pending) {
      const refreshed: Promise<unknown> = id === "chatgpt" ? this.listChatGPTModels().catch(error => Log.agent.warning(`Providers.chatGPTModels failed error=${errorText(error)}`))
        : this.discoveryAuth(id).then(async access => {
          if (access) await this.discover(id).catch(error => Log.agent.warning(`ProviderRegistry.discover provider=${id} error=${errorText(error)}`));
          else await this.models.refresh({ providers: [id], signal: AbortSignal.timeout(12000) });
        });
      pending = refreshed.finally(() => this.refreshing.delete(id));
      this.refreshing.set(id, pending);
    }
    await pending;
  }

  private async listChatGPTModels() {
    this.chatGPTModelsChecked = Date.now();
    const resolved = await this.models.getAuth("chatgpt");
    if (!resolved?.auth.apiKey) return;
    const response = await (this.chatGPTFixture ?? fetch)(new URL("models", chatGPT.url), { redirect: "error", signal: AbortSignal.timeout(12000),
      headers: { Authorization: "Bearer " + resolved.auth.apiKey, Accept: "application/json" } });
    if (!response.ok) throw new Error(`The ChatGPT model list returned HTTP ${response.status}`);
    const body = await response.json() as { models?: ListedChatGPTModel[] };
    const models = Array.isArray(body.models) ? body.models.flatMap(listedChatGPTModel) : [];
    if (!models.length) throw new Error("ChatGPT returned no models");
    useLiveChatGPTModels(models);
    await jsonWrite(this.chatGPTModelsPath, { fetchedAt: this.chatGPTModelsChecked, models });
    Log.agent.info(`Providers.chatGPTModels count=${models.length}`);
  }

  async key(id: string, key: string) {
    const provider = this.models.getProvider(id);
    if (!provider) throw new Error("Model provider not found");
    if (!provider.auth.apiKey) throw new Error(id === "chatgpt" ? "Use Sign in with ChatGPT to connect your plan." : "This provider does not accept API keys.");
    if (key.trim()) await this.vault.modify(id, async () => ({ type: "api_key", key: key.trim() }));
    else await this.vault.delete(id);
    if (key.trim()) await this.refresh(id);
    return this.list();
  }

  async login(id: string, interaction: AuthInteraction) {
    const timeout = AbortSignal.timeout(15 * 60000);
    await this.models.login(id, "oauth", { ...interaction, signal: interaction.signal ? AbortSignal.any([interaction.signal, timeout]) : timeout },
      { agentName: "OpenOx", getDeviceId: () => this.deviceID });
    if (id === "chatgpt") {
      const credential = await this.vault.read(id);
      if (credential?.type !== "oauth" || !chatGPTConnected(credential)) {
        throw new Error("Allow OpenOx to use your ChatGPT plan, then continue with ChatGPT again.");
      }
    }
    if (id === "github-copilot") await this.saveGitHubAccount(id);
    await this.refresh(id);
    return this.list();
  }

  private async saveGitHubAccount(id: string) {
    const credential = await this.vault.read(id);
    if (credential?.type !== "oauth" || "enterpriseUrl" in credential && credential.enterpriseUrl) return;
    const response = await fetch("https://api.github.com/user", { signal: AbortSignal.timeout(10000), redirect: "error",
      headers: { Authorization: "Bearer " + credential.refresh, Accept: "application/vnd.github+json", "User-Agent": "Ox" } }).catch(() => undefined);
    const account = response?.ok ? await response.json().catch(() => undefined) as { login?: unknown } | undefined : undefined;
    if (typeof account?.login === "string") await this.vault.saveServiceKey("provider-account:" + id, account.login);
  }

  async logout(id: string) {
    if (id === "github-copilot") await this.vault.saveServiceKey("provider-account:" + id, "");
    if (id === "chatgpt") {
      this.vault.beginChatGPTSignOut();
      let previous: Extract<Credential, { type: "oauth" }> | undefined;
      const credential = await this.vault.modify(id, async current => {
        const registration = chatGPTRegistration(current);
        if (!registration || current?.type !== "oauth") return;
        previous = current;
        return { ...registration, type: "oauth", access: "", refresh: "", expires: Number.MAX_SAFE_INTEGER, scopes: [] };
      });
      if (previous) void this.revokeChatGPT(previous);
      else if (credential) await this.models.logout(id);
    } else await this.models.logout(id);
    return this.list();
  }

  private async revokeChatGPT(credential: Extract<Credential, { type: "oauth" }>) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { await this.chatGPTAccount.revoke(credential); return; }
      catch {
        console.warn("provider.chatgpt.revocationUnconfirmed", { attempt });
        if (attempt < 3) await delay(attempt * 2000, undefined, { ref: false });
      }
    }
  }

  private async customKey(saved: CustomLLMProvider | undefined, url: string, key: string) {
    if (key.trim() || !saved || new URL(saved.url).origin !== new URL(url).origin) return key.trim();
    const credential = await this.vault.read(saved.id);
    return credential?.type === "api_key" ? credential.key ?? "" : "";
  }

  async discoverCustom(address: string, key: string, id?: string) {
    const url = normalizedBaseURL(address);
    const models = await discoverCustomModels(url, await this.customKey(this.custom.find(item => item.id === id), url, key));
    return models.map(({ id, name }) => ({ id, name }));
  }

  private async saveCustom(custom: CustomLLMProvider) {
    const next = this.custom.some(item => item.id === custom.id) ? this.custom.map(item => item.id === custom.id ? custom : item) : [...this.custom, custom];
    await jsonWrite(this.customPath, next);
    this.custom = next;
    this.install(custom);
  }

  async add({ id, name, url: address, model, key, reasoning }: { id?: string; name: string; url: string; model: string; key: string; reasoning: boolean }) {
    if (!name.trim() || !model.trim()) throw new Error("Enter a provider name and choose a model");
    const url = normalizedBaseURL(address);
    const previous = this.custom.find(item => item.id === id);
    if (id && !previous) throw new Error("Model provider not found");
    const credential = await this.customKey(previous, url, key);
    const listed = await discoverCustomModels(url, credential).catch(() => []);
    const chosen = listed.find(item => item.id === model.trim()) ?? { id: model.trim(), name: model.trim() };
    const custom = { id: previous?.id ?? "custom-" + randomUUID(), name: name.trim(), url, model: chosen.id, reasoning,
      models: [chosen, ...listed.filter(item => item.id !== chosen.id)] };
    if (credential) await this.vault.modify(custom.id, async () => ({ type: "api_key", key: credential }));
    else if (previous) await this.vault.delete(custom.id);
    await this.saveCustom(custom);
    return { provider: custom.id, providers: await this.list() };
  }

  defaults() {
    return nativeProviders.map(item => item.definition);
  }

  savedDefinitions() { return Object.values(this.saved); }

  definition(id: string): ProviderDefinition {
    const saved = this.saved[id];
    if (saved) return saved;
    const custom = this.custom.find(item => item.id === id);
    if (custom) return { id, name: custom.name, url: custom.url, api: "openai-chat-completions", auth: { kind: "bearer" }, models: custom.models ?? [{ id: custom.model!, name: custom.model! }] };
    const bundled = nativeProviders.find(item => item.definition.id === id && this.models.getProvider(id));
    if (!bundled) throw new Error("Model provider definition not found");
    return { ...bundled.definition, ...id === "chatgpt" ? { models: chatGPTModels() } : this.native.has(id) ? { models: this.discovered[id]?.models ?? [] } : {} } as ProviderDefinition;
  }

  validate(value: unknown): ProviderDefinition {
    const checked = validateAgainstSchema(providerSchema as never, value);
    if (!checked.ok) throw new Error("Invalid provider definition: " + checked.errors.join("; "));
    const definition = value as ProviderDefinition;
    providerAddress(definition.url);
    const bundled = nativeProviders.find(item => item.definition.id === definition.id)?.definition.models as DefinitionModel[] | undefined;
    const renamed = definition.models.find(model => model.wireID && model.wireID !== model.id && definition.id !== "chatgpt"
      && bundled?.find(item => item.id === model.id)?.wireID !== model.wireID);
    if (renamed) throw new Error(`The model ${renamed.id} needs a separate wireID, which Windows supports only for ChatGPT and for wireIDs this provider already uses`);
    if (!this.models.getProvider(definition.id)) {
      if (definition.api !== "openai-chat-completions" || !["none", "bearer"].includes(definition.auth.kind)) {
        throw new Error("New providers on Windows must use the openai-chat-completions API with none or bearer authentication");
      }
      if (!definition.models.length) throw new Error("A new provider needs at least one model");
    }
    return definition;
  }

  async save(value: unknown) {
    const checked = this.validate(value);
    const definition = this.native.has(checked.id) ? { ...checked, models: [] } : checked;
    const known = [...Object.values(this.saved), ...this.custom, ...this.defaults()].find(item => item.id === definition.id);
    const previous = known?.url ?? this.models.getProvider(definition.id)?.baseUrl ?? "";
    if (URL.parse(previous)?.origin !== new URL(definition.url).origin) await this.vault.delete(definition.id);
    const next = { ...this.saved, [definition.id]: definition };
    await jsonWrite(this.definitionsPath, next);
    this.saved = next;
    this.apply(definition);
  }

  async remove(id: string) {
    if (this.custom.some(item => item.id === id)) {
      await this.logout(id);
      const custom = this.custom.filter(item => item.id !== id);
      await jsonWrite(this.customPath, custom);
      this.custom = custom;
      this.models.deleteProvider(id);
      return;
    }
    if (!this.saved[id]) throw new Error("Only saved provider definitions can be deleted");
    await this.logout(id);
    const { [id]: _removed, ...next } = this.saved;
    await jsonWrite(this.definitionsPath, next);
    this.saved = next;
    if (id === "chatgpt") useSavedChatGPTModels(undefined);
    if (this.native.has(id)) return;
    const base = this.bases.get(id);
    if (base) this.models.setProvider(base);
    else this.models.deleteProvider(id);
    this.bases.delete(id);
    this.added.delete(id);
    if (this.discovered[id]) this.extend(id);
  }

  async summaries() {
    const providers = await this.list();
    return Promise.all(providers.map(async item => {
      const bundled = nativeProvider(item.id);
      const saved = this.saved[item.id];
      const definition = saved ?? bundled?.definition;
      const presentation = bundled?.presentation;
      const provider = this.models.getProvider(item.id);
      return { id: item.id, name: item.name, source: saved ? (this.added.has(item.id) ? "added" : "override") : item.id.startsWith("custom-") ? "added" : "bundled",
        api: definition?.api ?? "openai-chat-completions", url: definition?.url ?? provider?.baseUrl ?? "", website: presentation?.website ?? null,
        regions: presentation?.regions ?? ["global"], inferenceLocation: presentation?.inferenceLocation ?? "remote",
        models: item.models.length, availableModels: item.configured ? item.models.length : 0, authentication: await this.status(item.id),
        access: { methods: item.auth === "oauth" ? ["oauth"] : item.acceptsKey ? ["api-key"] : [], credentialKind: presentation?.credentialKind ?? null, optional: item.auth === "ambient", notice: presentation?.authNotice ?? null },
        capabilities: { supportsTools: true, canLoadModels: !!item.refreshable, reasoningPolicy: "providerDefault" }, gettingStarted: presentation?.offer ?? null };
    }));
  }

  async status(id: string) {
    const provider = this.models.getProvider(id);
    if (!provider) throw new Error("Model provider not found");
    if (this.saved[id]?.auth.kind === "none") return "not-required";
    if (await this.models.checkAuth(id).catch(() => undefined)) return "authenticated";
    return provider.auth.apiKey || provider.auth.oauth ? "required" : "unavailable";
  }

  private extend(id: string) {
    const base = this.bases.get(id) ?? this.models.getProvider(id);
    if (!base || !nativeProvider(id) || this.saved[id]) return;
    this.bases.set(id, base);
    this.models.setProvider({ ...base, getAllModels: undefined, getModels: () => this.withDiscovered(id, base.getModels()) });
  }

  private withDiscovered(id: string, current: readonly Model<string>[]) {
    const entry = nativeProvider(id);
    const fresh = entry ? (this.discovered[id]?.models ?? []).filter(model => !current.some(item => item.id === model.id)) : [];
    const media = (model: Model<string>) => (this.discovered[id]?.models.find(item => item.id === model.id)?.input ?? []).filter(kind => kind === "audio" || kind === "video");
    return [...current.map(model => ({ ...model, input: [...new Set([...model.input, ...media(model)])] as Model<string>["input"] })), ...fresh.map((model): Model<string> => ({ ...this.convert({ ...entry!.definition, id }, model, nearest(model.id, current)) as Model<string>,
      ...model.reasoningEfforts?.length ? { thinkingLevelMap: thinkingMap(model.reasoningEfforts) } : {} }))];
  }

  private apply(definition: ProviderDefinition) {
    if (this.native.has(definition.id)) return;
    if (definition.id === "chatgpt") {
      useSavedChatGPTModels(definition.models);
    }
    const base = this.added.has(definition.id) ? undefined : this.bases.get(definition.id) ?? this.models.getProvider(definition.id);
    if (!base) {
      this.models.setProvider(createProvider({
        id: definition.id, name: definition.name, baseUrl: definition.url, auth: this.keyAuth,
        models: definition.models.map(model => this.convert(definition, model, undefined)), api: { stream, streamSimple },
      }));
      this.added.add(definition.id);
      return;
    }
    this.bases.set(definition.id, base);
    const merged = () => {
      const current = this.withDiscovered(definition.id, base.getModels());
      const saved = definition.models.filter(model => definition.id !== "chatgpt" || !retiredChatGPTModel(model.id)).map(model => this.convert(definition, model, current.find(item => item.id === model.id) ?? current[0]));
      return [...current.filter(item => !saved.some(model => model.id === item.id)), ...saved];
    };
    this.models.setProvider({ ...base, getModels: merged, getAllModels: undefined });
  }

  private convert(definition: ProviderDefinition, model: DefinitionModel, template: Model<string> | undefined) {
    return { ...template, id: model.id, name: model.name, provider: definition.id, baseUrl: template?.baseUrl ?? definition.url,
      api: template?.api ?? "openai-completions",
      reasoning: model.reasoningEfforts ? model.reasoningEfforts.some(level => level !== "none") : template?.reasoning ?? false,
      input: model.input ? ["text", "image", "audio", "video"].filter(kind => model.input!.includes(kind)) : template?.input ?? ["text"],
      cost: template?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextTokens ?? template?.contextWindow ?? 128000, maxTokens: model.outputTokens ?? template?.maxTokens ?? 16384 } as Model<"openai-completions">;
  }
}
