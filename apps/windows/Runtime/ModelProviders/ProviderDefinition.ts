import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import sharedProviders from "../../../shared/Runtime/ModelProviders/providers.json" with { type: "json" };
import chatGPTFallback from "./chatgpt-models.json" with { type: "json" };
import { thinkingLevels, type ModelChoice, type Thinking } from "../../Windows/Shared/contracts";

export type DefinitionModel = { id: string; name: string; wireID?: string; contextTokens?: number; outputTokens?: number; input?: string[]; reasoningEfforts?: string[];
  options?: { serviceTier?: string; [key: string]: unknown } };

export type DefinitionOptions = { maxTokensField?: string; reasoningFormat?: string; reasoningEffort?: string; cacheRouting?: string;
  extraBody?: Record<string, unknown>; headers?: Record<string, string> };
export type ModelDiscovery = { format: string; catalog?: string; rules?: { match: string; exclude?: boolean; outputTokens?: number }[] };
export type NativeProvider = {
  definition: { id: string; name: string; url: string; api: string; auth: { kind: string; header?: string; adapter?: string }; models: DefinitionModel[]; options?: DefinitionOptions };
  presentation: { website?: string; iconURL?: string; regions?: string[]; credentialKind?: string; authNotice?: string; inferenceLocation?: string;
    offer?: { priority: number; summary: string; regions?: string[] } };
  discovery?: ModelDiscovery;
};

export const nativeProviders = (sharedProviders as unknown as NativeProvider[]).map(item => item.definition.id === "chatgpt"
  ? { ...item, definition: { ...item.definition, models: chatGPTFallback as DefinitionModel[] } } : item);

const libraryIDs: Record<string, string> = { gemini: "google", "claude-subscription": "anthropic", "amazon-bedrock:responses": "amazon-bedrock",
  "amazon-bedrock:messages": "amazon-bedrock", "zai-coding-plan:global": "zai", "zai-coding-plan:china": "zai-coding-cn", "kimi:global": "moonshotai",
  "kimi:china": "moonshotai-cn", "minimax:china": "minimax-cn" };
export const libraryID = (id: string) => libraryIDs[id] ?? id;
export const nativeProvider = (id: string) => nativeProviders.find(item => item.definition.id === id) ?? nativeProviders.find(item => libraryID(item.definition.id) === id);

export function providerBase({ url, api }: { url: string; api: string }) {
  const base = url.replace(/\/+$/, "");
  return api === "anthropic-messages" && !/\/v\d+$/.test(base) ? base + "/v1" : base;
}

export const thinkingMap = (efforts: string[] = []) => Object.fromEntries(thinkingLevels.map(level => {
  const effort = level === "off" ? "none" : level;
  return [level, efforts.includes(effort) ? effort : null];
}));

const bundled = new Map<string, DefinitionModel>(chatGPTFallback.map(model => [model.id, model]));
const live = new Map<string, DefinitionModel>();
const saved = new Map<string, DefinitionModel>();

export function useSavedChatGPTModels(models: DefinitionModel[] | undefined) {
  saved.clear();
  for (const model of models ?? []) saved.set(model.id, model);
}

export function useLiveChatGPTModels(models: DefinitionModel[]) {
  live.clear();
  for (const model of models) live.set(model.id, model);
}

export const retiredChatGPTModel = (id: string) => {
  const model = bundled.get(id);
  return !!model && live.size > 0 && !live.has(model.wireID ?? id);
};

export const chatGPTModels = () => [...live.values(), ...[...bundled.values()].filter(model => !live.has(model.id) && !retiredChatGPTModel(model.id))];

export const chatGPTModel = (id: string) => saved.get(id) ?? live.get(id) ?? bundled.get(id);

export function chatGPTThinking(id: string): Thinking[] | undefined {
  const model = chatGPTModel(id);
  return model && Array.isArray(model.reasoningEfforts)
    ? model.reasoningEfforts.flatMap(effort => thinkingLevels.filter(level => level === (effort === "none" ? "off" : effort))) : undefined;
}

export const modelChoice = (model: Model<string>): ModelChoice => ({
  provider: model.provider, id: model.id, name: model.name, reasoning: model.reasoning, images: model.input.includes("image"),
  thinkingLevels: model.provider === "chatgpt" ? chatGPTThinking(model.id) : model.reasoning ? getSupportedThinkingLevels(model) : undefined,
});
