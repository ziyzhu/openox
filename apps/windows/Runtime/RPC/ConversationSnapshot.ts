import { createHash } from "node:crypto";
import type { Message as ModelMessage } from "@earendil-works/pi-ai";
import type { Conversations } from "../Conversations/ConversationManager";
import type { Providers } from "../../Windows/Main/providers";
import type { Requests } from "../../Windows/Main/tools";
import type { Attachment, Conversation, Message, Request } from "../../Windows/Shared/contracts";

export function pendingPrompt(request: Request) {
  const { form, kind } = request;
  const requiresApp = !(kind === "choice" || kind === "approval" || kind === "form" && form?.plain === true);
  return { id: request.id, prompt: request.title, requiresApp,
    options: requiresApp || form ? [] : request.choices ?? [], allowsCustomAnswer: !requiresApp && request.custom === true,
    ...form ? { fields: form.fields.map(({ name, label }) => ({ name, label })) } : {} };
}

export function blockID(conversation: string, message: string) {
  const hash = createHash("sha256").update(conversation + "/" + message).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), "8" + hash.slice(13, 16), "8" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
}

function attachmentBlocks(attachments: readonly Attachment[] = []) {
  return attachments.map(({ id, name, mime, size }) => ({ fileName: id, displayName: name, virtualPath: "/" + id, contentType: mime, size }));
}

function messageBlock(message: Message) {
  const attachments = attachmentBlocks(message.attachments);
  if (message.role === "user") {
    return message.skill ? { type: "userSkill", text: message.text, skillInvocation: { skill: message.skill, argument: message.text }, attachments }
      : { type: "userText", text: message.text, attachments };
  }
  const items = [...message.text && message.role === "assistant" ? [{ text: message.text }] : [], ...attachments.map(artifact => ({ artifact }))];
  return items.length ? { type: "agentContent", items } : undefined;
}

export function transcriptBlocks(conversation: string, value: Conversation, request?: Request) {
  const blocks: object[] = value.messages.flatMap(message => {
    const kind = messageBlock(message);
    return kind ? [{ id: blockID(conversation, message.id), createdAt: new Date(message.time || value.updated).toISOString(), kind }] : [];
  });
  if (request) {
    const { prompt, options } = pendingPrompt(request);
    blocks.push({ id: request.id, createdAt: new Date(request.time ?? value.updated).toISOString(),
      kind: { type: "confirm", promptKind: request.kind === "approval" ? "permission" : "choice", prompt, options } });
  }
  return blocks;
}

export function wireModel(providers: Providers, value: Pick<Conversation, "model">) {
  const model = value.model && providers.models.getModel(value.model.provider, value.model.id);
  return { ...value.model, maxContext: model?.contextWindow, maxTokens: model?.maxTokens };
}

function wireMessage(message: ModelMessage, index: number) {
  if (message.role === "system") return [];
  const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  const content = blocks.flatMap((block): object[] => {
    if (block.type === "text") return [{ type: "text", text: { text: block.text } }];
    if (block.type === "thinking") return [{ type: "thinking", thinking: { text: block.thinking } }];
    if (block.type === "toolCall") return [{ type: "toolCall", toolCall: { id: block.id, name: block.name, arguments: block.arguments } }];
    return [];
  });
  const body = message.role === "assistant" ? { content, stopReason: message.stopReason,
    usage: { ...message.usage, input: message.usage.input + message.usage.cacheRead + message.usage.cacheWrite,
      cachedInput: message.usage.cacheRead, cacheWriteInput: message.usage.cacheWrite } }
    : message.role === "toolResult" ? { content, toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError }
    : { content };
  return [{ id: String(index), timestamp: message.timestamp, type: message.role, [message.role]: body }];
}

export async function conversationSnapshot(conversations: Conversations, providers: Providers, requests: Requests, value: Conversation) {
  const [inspection, memory, soul] = await Promise.all([conversations.inspection(value.id), conversations.files.text("MEMORY.md"), conversations.files.text("SOUL.md")]);
  const { systemPrompt } = inspection;
  const request = requests.pending(value.id);
  const id = conversations.wireID(value.id);
  return { data: { id, model: wireModel(providers, value),
    systemPrompt, renderedSystemPrompt: systemPrompt, soul: typeof soul === "string" ? soul : "", memory: typeof memory === "string" ? memory : "",
    tools: inspection.tools.map(({ name, description, parameters }) => ({ name, description, parameters, strict: false })),
    messages: inspection.messages.flatMap(wireMessage), blocks: transcriptBlocks(id, value, request), isBusy: !!value.running || !!request,
    pendingPrompt: request && pendingPrompt(request) } };
}
