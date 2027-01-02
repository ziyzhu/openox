import type { Api, ImageContent, Message, Model, TextContent } from "@earendil-works/pi-ai";
import type { DurableRuntime, JSONObject } from "./DurableRuntime";
import type { RecordedTrace } from "../Conversations/InvocationPreview";
import { FileReferenceAdapter } from "../Agent/ModelAdapters/FileReferenceAdapter";
import { ImagePreparer } from "../Files/ImageEncoding";
import { PDFPreparer } from "../Files/PDFPreparer";
import { VideoTransmission } from "../Files/VideoTransmission";
import { fileBytes, bytesHash } from "../Storage/StorageRoot";

export type TransientAttachment = { kind: "image" | "pdf" | "text" | "file"; mimeType: string; displayName: string; data: Uint8Array; reference?: string };
type Block = JSONObject & { type?: string };

const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const textLimit = 256 * 1024;
const referenceDateSeconds = 978_307_200;

export const DurableMessageCodec = {
  async modelMessages(values: JSONObject[], model: Model<Api>, runtime: DurableRuntime, profileID: string): Promise<Message[]> {
    const messages: Message[] = [];
    for (const value of values) messages.push(await modelMessage(value, model, runtime, profileID));
    return messages;
  },

  toolCalls(message: unknown) {
    const content = (message as { content?: unknown })?.content;
    return Array.isArray(content) ? content.filter((block): block is JSONObject & { type: "toolCall"; id: string; name: string; arguments: unknown } =>
      !!block && typeof block === "object" && (block as Block).type === "toolCall" && typeof (block as Block).id === "string") : [];
  },

  toolDetails(result: { toolCallId: string; toolName: string; isError: boolean; diagnostics?: unknown; truncated?: boolean; trace?: RecordedTrace }) {
    const details = { toolCallId: result.toolCallId, toolName: result.toolName, content: [],
      ...result.diagnostics === undefined || result.diagnostics === null ? {} : { diagnostics: { structuredContent: result.diagnostics } },
      isError: result.isError, truncated: result.truncated ?? false, timestamp: Date.now() / 1000 - referenceDateSeconds, transientAttachments: [], activatedSkills: [], ...result.trace?.steps.length ? { trace: result.trace } : {} };
    return Buffer.from(JSON.stringify(details)).toString("base64");
  },

  transientReference(attachment: TransientAttachment, receipt: JSONObject, profileID: string) {
    if (typeof receipt.id !== "string" || typeof receipt.sha256 !== "string") throw new Error("Attachment has no committed file reference");
    return { type: "text", text: `[Attachment: ${attachment.displayName}]`, oxAttachment: receipt.id, oxProfileID: profileID,
      oxTransientAttachment: { kind: attachment.kind, mimeType: attachment.mimeType, displayName: attachment.displayName,
        size: attachment.data.length, sha256: bytesHash(attachment.data) } };
  },
};

async function modelMessage(value: JSONObject, model: Model<Api>, runtime: DurableRuntime, profileID: string): Promise<Message> {
  const role = value.role;
  if (role === "system") return { role: "system", content: typeof value.text === "string" ? value.text : "", timestamp: Number(value.timestamp) || 0 } as Message;
  const raw = typeof value.content === "string" ? [{ type: "text", text: value.content }] : Array.isArray(value.content) ? value.content as Block[] : [];
  const blocks = raw.filter(block => block.oxTransientContext !== true);
  const references = blocks.filter(block => block.oxTransientAttachment !== undefined);
  if (references.length && role !== "toolResult") throw new Error("Transient media requires a tool result");
  const content: Block[] = [];
  for (const block of blocks) {
    if (block.oxTransientAttachment !== undefined) continue;
    if (typeof block.oxAttachment !== "string") { content.push(strip(block)); continue; }
    content.push(...await attachment(block, model, runtime, profileID));
  }
  for (const reference of references) content.push(...await transient(reference, model, runtime, profileID));
  if (role === "assistant") {
    const assistant = { ...value, content } as JSONObject;
    if (assistant.model === model.id) { assistant.api = model.api; assistant.provider = model.provider; }
    return assistant as unknown as Message;
  }
  return { ...value, content } as unknown as Message;
}

function strip(block: Block): Block {
  if (block.type === "text") {
    const { oxThoughtSignature: _signature, ...rest } = block;
    return rest;
  }
  return block;
}

async function attachment(block: Block, model: Model<Api>, runtime: DurableRuntime, profileID: string) {
  const name = block.oxAttachment as string;
  if (typeof block.oxProfileID === "string" && block.oxProfileID.toUpperCase() !== profileID.toUpperCase()) throw new Error("Provider attachment belongs to another immutable Profile scope");
  const display = typeof block.text === "string" ? block.text.replace(/^\[Attachment: |\]$/g, "") : name;
  return resolved(name, display, undefined, model, runtime);
}

async function transient(block: Block, model: Model<Api>, runtime: DurableRuntime, profileID: string) {
  const descriptor = block.oxTransientAttachment as JSONObject;
  const size = descriptor.size, digest = descriptor.sha256, name = block.oxAttachment;
  if (typeof name !== "string" || typeof block.oxProfileID !== "string" || block.oxProfileID.toUpperCase() !== profileID.toUpperCase() ||
    typeof size !== "number" || size < 0 || size > fileBytes || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) ||
    typeof descriptor.mimeType !== "string" || typeof descriptor.displayName !== "string" || !["image", "pdf", "text", "file"].includes(String(descriptor.kind))) {
    throw new Error("Transient reference does not belong to its immutable artifact owner");
  }
  return resolved(name, descriptor.displayName, descriptor.mimeType, model, runtime);
}

async function resolved(name: string, display: string, mimeType: string | undefined, model: Model<Api>, runtime: DurableRuntime): Promise<Block[]> {
  const metadata = await runtime.command<{ file?: JSONObject | null }>({ action: "fileStat", path: name });
  const file = metadata.file;
  if (!file) return [{ type: "text", text: `[File unavailable: ${display}]` }];
  let path = typeof file.path === "string" ? file.path : name;
  let type = mimeType ?? mime(path);
  let data: Uint8Array;
  if (typeof file.size === "number" && file.size > fileBytes) {
    const compressed = await VideoTransmission.modelInput(file, runtime, display);
    if (!compressed) return [{ type: "text", text: `[Attachment too large to send to the model: ${display}]` }];
    data = compressed.data;
    path = path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/${compressed.name}` : compressed.name;
    type = mime(path);
  } else data = await runtime.readFile(file);
  if (imageTypes.has(type)) {
    if (!model.input.includes("image")) return [{ type: "text", text: FileReferenceAdapter.recovery("image", path) }];
    const prepared = ImagePreparer.prepare(data, type);
    const image: ImageContent = { type: "image", data: Buffer.from(prepared.data).toString("base64"), mimeType: prepared.mimeType };
    return [{ type: "text", text: `[Attachment: /${path}]` }, image as unknown as Block];
  }
  if (type === "application/pdf") return [{ type: "text", text: `[Attachment: /${path}]\n${await PDFPreparer.text(data)}` }];
  if (FileReferenceAdapter.supportsMedia(type, model)) {
    const media: ImageContent = { type: "image", data: Buffer.from(data).toString("base64"), mimeType: type };
    return [{ type: "text", text: `[Attachment: /${path}]` }, media as unknown as Block];
  }
  const text = data.length <= textLimit ? utf8(data) : undefined;
  if (text !== undefined) return [{ type: "text", text: `[Attachment: /${path}]\n${text}` } satisfies TextContent as unknown as Block];
  const readable = data.length > textLimit && utf8(data) !== undefined;
  return [{ type: "text", text: readable ? `[Attachment: /${path} (${type}, ${data.length} bytes); read it with ox.fs if needed]` : FileReferenceAdapter.recovery("file", path) }];
}

function utf8(data: Uint8Array) {
  if (data.includes(0)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return undefined; }
}

const mimeTypes: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
    txt: "text/plain", md: "text/markdown", json: "application/json", csv: "text/csv", html: "text/html",
    mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/m4a", aac: "audio/aac", flac: "audio/flac", aiff: "audio/aiff", mpeg: "video/mpeg" };

export const mime = (path: string) => mimeTypes[path.split(".").at(-1)?.toLowerCase() ?? ""] ?? "application/octet-stream";

export function mimeExtension(type: string) {
  const extension = Object.keys(mimeTypes).find(key => mimeTypes[key] === type.toLowerCase());
  return extension && "." + extension;
}
