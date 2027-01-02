import { randomUUID } from "node:crypto";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { Providers } from "../../Windows/Main/providers";

const maxTextBytes = 131_072;
const timeout = 120_000;

function generationMessages(value: unknown, model: { id: string; api: string; provider: string }): Message[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) throw new Error("Provide 1 to 64 messages");
  return value.map((entry: { role?: unknown; content?: unknown } | null) => {
    const role = entry?.role, content = entry?.content;
    if (role !== "user" && role !== "assistant" || typeof content !== "string" || !content) {
      throw new Error("Messages require a user or assistant role and nonempty text content");
    }
    if (role === "user") return { role, content, timestamp: Date.now() };
    return { role, content: [{ type: "text", text: content }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as AssistantMessage;
  });
}

export async function generate(providers: Providers, options: Record<string, unknown>, signal: AbortSignal) {
  const model = providers.models.getModel(String(options.id), String(options.model));
  const limit = options.maxOutputTokens;
  if (!model || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > Math.min(8192, model.maxTokens) || !model.input.includes("text")) {
    throw new Error("Choose an available text model and an output limit within 1...8192 and the model's limit");
  }
  const { systemPrompt } = options;
  if (systemPrompt !== undefined && (typeof systemPrompt !== "string" || !systemPrompt)) throw new Error("systemPrompt must be nonempty text");
  const messages = generationMessages(options.messages, model);
  const supplied = [systemPrompt ?? "", ...(options.messages as { content: string }[]).map(message => message.content)];
  if (supplied.reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) > maxTextBytes) throw new Error("Supplied generation text exceeds 128 KiB");
  if (await providers.status(model.provider) === "required") throw new Error("Provider is not ready; authenticate or choose a supported model");
  const deadline = AbortSignal.timeout(timeout);
  const result = await providers.models.completeSimple(model, { systemPrompt, messages }, { maxTokens: limit, sessionId: randomUUID(), cacheRetention: "none", signal: AbortSignal.any([signal, deadline]) });
  signal.throwIfAborted();
  if (deadline.aborted) throw new Error("Provider generation timed out after 120 seconds");
  if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error(result.errorMessage ?? "Provider generation failed");
  if (result.stopReason === "toolUse" || result.content.some(block => block.type === "toolCall")) throw new Error("Provider generation does not support tool calls");
  const { input, output, cacheRead, cacheWrite, totalTokens } = result.usage;
  return { id: model.provider, model: model.id, text: result.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""), stopReason: result.stopReason,
    usage: { input, output, cachedInput: cacheRead, cacheWriteInput: cacheWrite, totalTokens } };
}
