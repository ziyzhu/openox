import type { AssistantMessage, Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryDraft, JsonObject } from "@earendil-works/pi-durable";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { bytesHash, newID } from "../Storage/StorageRoot";
import type { Attachment, Conversation } from "../../Windows/Shared/contracts";

const appleEpoch = 978307200000;
const at = (timestamp: number) => (timestamp - appleEpoch) / 1000;
type NativeResult = { toolCallId: string; toolName: string; content: unknown[]; isError: boolean; timestamp: number };
type AgentTurn = { at: number; generations: { id: string; at: number; model: string; outcome: { type: string; at: number }; assistantMessage: unknown }[];
  steps: { id: string; generation: string; type: string; text?: string; reasoning?: string; toolCall?: unknown; toolResult?: NativeResult; action?: unknown }[];
  outcome: { type: string; at: number } };

export async function exportAppleConversation(target: string, conversation: Conversation, entries: ExportedEntry[], attachments: (Attachment & { base64: string })[]) {
  const names = new Map<string, string>(), used = new Set<string>();
  const artifacts = new Map<string, Buffer>();
  for (const item of attachments) {
    if (names.has(item.id)) continue;
    const cleaned = item.name.replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/^[. ]+|[. ]+$/g, "");
    const suffix = extname(cleaned);
    const extension = suffix.length <= 20 ? suffix : "";
    const stem = cleaned.slice(0, cleaned.length - extension.length).slice(0, 140 - extension.length).trimEnd();
    const base = (stem || "Attachment") + extension;
    let filename = base;
    while (used.has(filename.toLowerCase())) filename = newID().slice(0, 8) + "-" + base;
    names.set(item.id, filename);
    used.add(filename.toLowerCase());
    artifacts.set("artifacts/" + filename, Buffer.from(item.base64, "base64"));
  }
  const turns = appleTurns(conversation, entries, names);
  if (!turns.length) throw new Error("Send a message before exporting this conversation");
  const payload = new Map<string, Buffer>([["turns.jsonl", Buffer.from(turns.map(turn => JSON.stringify(turn)).join("\n") + "\n")], ...artifacts]);
  const seconds = at(conversation.updated || Date.now());
  const header = Buffer.from(JSON.stringify({ packageVersion: 1, transcriptSchemaVersion: 1, title: conversation.title,
    createdAt: at(conversation.messages[0]?.time || Date.now()), lastActivity: seconds, exportedAt: at(Date.now()), turnCount: turns.length,
    artifactCount: artifacts.size, hasContext: false, hasCompactedContext: false, serviceDomains: conversation.services.map(id => id.replace(/^device:/, "ios:")),
    files: [...payload].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: bytesHash(bytes) })) }, null, 2));
  const temp = target + "." + newID() + ".partial";
  const archive = new yazl.ZipFile();
  for (const [name, bytes] of payload) archive.addBuffer(bytes, name);
  archive.addBuffer(header, "conversation.json");
  try {
    const done = pipeline(archive.outputStream, createWriteStream(temp, { flags: "wx" }));
    archive.end();
    await done;
    await rename(temp, target);
  } finally { await rm(temp, { force: true }); }
}

export function appleTurns(conversation: Pick<Conversation, "messages">, entries: ExportedEntry[], names: ReadonlyMap<string, string>) {
  const rewrite = (text: string) => {
    let result = text;
    for (const [path, filename] of names) {
      result = result.replaceAll("/" + path, "artifacts/" + filename).replaceAll("/" + encodeURI(path), "artifacts/" + encodeURI(filename));
    }
    return result;
  };
  const nativeContent = (blocks: AssistantMessage["content"]) => blocks.flatMap((part): unknown[] => {
    if (part.type === "text") return [{ type: "text", text: { text: rewrite(part.text), textSignature: part.textSignature } }];
    if (part.type === "thinking") return [{ type: "thinking", thinking: { thinking: part.thinking, thinkingSignature: part.thinkingSignature } }];
    if (part.type === "toolCall") return [{ type: "toolCall", toolCall: { id: part.id, name: part.name, arguments: part.arguments, thoughtSignature: part.thoughtSignature } }];
    return [];
  });
  const turns: { id: string; type: string; user?: unknown; agent?: AgentTurn }[] = [];
  let active: AgentTurn | undefined;
  const seenCalls = new Map<string, AgentTurn["steps"][number]>();
  const userViews = conversation.messages.filter(message => message.role === "user");
  let userIndex = 0;
  for (const entry of entries) {
    for (const message of (entry.model ?? []) as Message[]) {
      if (message.role === "user") {
        active = undefined;
        seenCalls.clear();
        const view = userViews[userIndex++];
        const fallback = typeof message.content === "string" ? message.content : message.content.filter(item => item.type === "text").map(item => item.text).join("\n");
        turns.push({ id: newID(), type: "user", user: { at: at(message.timestamp), intent: view?.text ?? fallback,
          attachments: (view?.attachments ?? []).flatMap(file => names.has(file.id) ? [names.get(file.id)!] : []) } });
      } else if (message.role === "assistant") {
        const time = at(message.timestamp);
        const outcome = message.stopReason === "aborted" ? { type: "cancelled", at: time }
          : message.stopReason === "error" ? { type: "failed", at: time, message: message.errorMessage || "The model did not finish the response." }
          : { type: "completed", at: time };
        if (!active) {
          active = { at: time, generations: [], steps: [], outcome };
          turns.push({ id: newID(), type: "agent", agent: active });
        }
        const generation = newID();
        active.generations.push({ id: generation, at: time, model: message.model || "agent", outcome,
          assistantMessage: { content: nativeContent(message.content), model: message.model || "agent", timestamp: time,
            stopReason: message.stopReason === "toolUse" || message.stopReason === "length" ? message.stopReason : "stop",
            usage: { input: (message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0) + (message.usage?.cacheWrite ?? 0), output: message.usage?.output ?? 0,
              cachedInput: message.usage?.cacheRead ?? 0, cacheWriteInput: message.usage?.cacheWrite ?? 0, totalTokens: message.usage?.totalTokens ?? 0 } } });
        for (const block of message.content) {
          const step = { id: newID(), generation };
          if (block.type === "text") active.steps.push({ ...step, type: "text", text: rewrite(block.text) });
          else if (block.type === "thinking") active.steps.push({ ...step, type: "reasoning", reasoning: block.thinking });
          else if (block.type === "toolCall") {
            const wire = { ...step, type: "wire", toolCall: { id: block.id, name: block.name, arguments: block.arguments } };
            active.steps.push(wire);
            seenCalls.set(block.id, wire);
          }
        }
        active.outcome = outcome;
      } else if (message.role === "toolResult") {
        const step = seenCalls.get(message.toolCallId);
        if (step) step.toolResult = { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError, timestamp: at(message.timestamp),
          content: message.content.flatMap(part => part.type === "text" ? [{ type: "text", text: { text: rewrite(part.text) } }] : []) };
      }
    }
    const artifacts = entry.kind === "ox.windows.attachment" ? [entry.data] : array(record(entry.data).artifacts);
    if (!artifacts.length || !active) continue;
    const generation = active.generations.at(-1)?.id;
    if (!generation) continue;
    const effects = artifacts.flatMap(item => {
      const name = names.get(str(record(item).id));
      return name ? [{ type: "artifact", artifact: name }] : [];
    });
    if (effects.length) active.steps.push({ id: newID(), generation, type: "action",
      action: { type: "execute", execute: { source: "", effects, outcome: { type: "succeeded", output: "" } } } });
  }
  return turns;
}

export const maxEntry = 64 * 1024 * 1024;
type RecordValue = Record<string, unknown>;
export type ImportedFile = Attachment & { reference: { oxAttachment: string; oxProfileID: string } };
type FileMap = ReadonlyMap<string, ImportedFile>;
type ExportedEntry = { kind: string; data?: unknown; model?: readonly unknown[] };
export const record = (value: unknown): RecordValue => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const str = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const timestamp = (value: unknown) => typeof value === "number" ? value * 1000 + appleEpoch : Date.parse(str(value)) || 0;
export const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
const id = (value: unknown) => str(value, str(record(value).rawValue)).toUpperCase();

function toolCall(value: unknown): ToolCall | undefined {
  const item = record(value);
  if (!str(item.id) || !str(item.name)) return;
  return { type: "toolCall", id: str(item.id), name: str(item.name), arguments: json(record(item.arguments)), thoughtSignature: str(item.thoughtSignature) || undefined };
}

function content(value: unknown, files: FileMap): AssistantMessage["content"] {
  return array(value).flatMap((raw): AssistantMessage["content"] => {
    const block = record(raw);
    if (block.type === "text") return [{ type: "text", text: str(block.text, str(record(block.text).text)) }];
    if (block.type === "thinking") return [{ type: "thinking", thinking: str(block.thinking, str(record(block.thinking).thinking)) }];
    if (block.type === "toolCall") return [toolCall(block.toolCall ?? block)].filter((call): call is ToolCall => !!call);
    if (block.type === "attachment") {
      const name = str(block.attachment);
      const file = files.get(name.toLowerCase());
      return [{ type: "text", text: file ? "[" + file.name + "](/" + encodeURI(file.id) + ")" : "[Unavailable historical attachment: " + name + "]" }];
    }
    return [];
  });
}

function assistant(value: unknown, alternate: RecordValue, files: FileMap, provider: string): AssistantMessage {
  const raw = record(value);
  const usage = record(raw.usage);
  const stop = str(raw.stopReason, "stop");
  return { role: "assistant", content: content(raw.content, files), api: "ox-native", provider,
    model: str(raw.model, str(alternate.model, "imported")),
    timestamp: timestamp(raw.timestamp ?? alternate.at),
    stopReason: stop === "toolUse" || stop === "length" || stop === "aborted" || stop === "error" ? stop : "stop",
    errorMessage: str(raw.errorMessage) || undefined,
    usage: { input: Math.max(0, number(usage.input) - number(usage.cachedInput) - number(usage.cacheWriteInput)),
      output: number(usage.output), cacheRead: number(usage.cachedInput), cacheWrite: number(usage.cacheWriteInput), totalTokens: number(usage.totalTokens),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function toolResult(value: unknown, files: FileMap): ToolResultMessage | undefined {
  const raw = record(value);
  if (!str(raw.toolCallId) || !str(raw.toolName)) return;
  return { role: "toolResult", toolCallId: str(raw.toolCallId), toolName: str(raw.toolName), isError: !!raw.isError, timestamp: timestamp(raw.timestamp),
    content: content(raw.content, files).flatMap(block => block.type === "text" ? [block] : []) };
}

function wire(value: unknown, files: FileMap, provider: string): Message[] {
  const raw = record(value);
  const kind = str(raw.type ?? raw.role);
  const body = record(raw[kind] ?? raw);
  switch (kind) {
    case "assistant": return [assistant(body, {}, files, provider)];
    case "user": return [{ role: "user", timestamp: timestamp(body.timestamp), content: content(body.content, files).filter(item => item.type === "text") }];
    case "system": return [{ role: "system", content: str(body.text ?? body.content), timestamp: timestamp(body.timestamp) }];
    case "toolResult": { const result = toolResult(body, files); return result ? [result] : []; }
    default: return [];
  }
}

function turnsEntries(turns: unknown[], files: FileMap, provider: string) {
  return turns.map((value): EntryDraft => {
    const turn = record(value);
    if (turn.type === "user") {
      const user = record(turn.user);
      const text = str(user.intent);
      const attachments = array(user.attachments).map(name => files.get(str(name).toLowerCase())).filter((file): file is ImportedFile => !!file);
      const model: Message[] = [{ role: "user", timestamp: timestamp(user.at), content: [{ type: "text", text },
        ...attachments.map(file => ({ type: "text" as const, text: "[Attachment: /" + file.id + "]", ...file.reference }))] }];
      return { kind: "ox.native.turn", data: json({ turn, text, attachments: attachments.map(({ reference: _, ...file }) => file) }), model };
    }
    if (turn.type !== "agent") throw new Error("Unsupported Apple conversation turn");
    const agent = record(turn.agent);
    const model = array(agent.generations).flatMap((raw): Message[] => {
      const generation = record(raw);
      const projected = assistant(generation.assistantMessage, generation, files, provider);
      const haveMessage = !!generation.assistantMessage;
      const results: ToolResultMessage[] = [];
      for (const step of array(agent.steps).map(record).filter(item => id(item.generation) === id(generation.id))) {
        if (!haveMessage && step.type === "text") projected.content.push({ type: "text", text: str(step.text) });
        if (!haveMessage && step.type === "reasoning") projected.content.push({ type: "thinking", thinking: str(step.reasoning) });
        const actual = toolResult(step.toolResult, files);
        const action = record(step.action);
        const name = { execute: "execute", confirm: "ask_user_confirmation", choice: "ask_user_choice" }[str(action.type)];
        const args = record(action[str(action.type)]);
        const call = toolCall(step.toolCall) ?? (actual ? { type: "toolCall" as const, id: actual.toolCallId, name: actual.toolName, arguments: {} } :
          name && !haveMessage ? { type: "toolCall" as const, id: id(step.id), name, arguments: { body: str(args.prompt), source: str(args.source) } } : undefined);
        if (call && !projected.content.some(block => block.type === "toolCall" && block.id === call.id)) projected.content.push(call);
        if (actual) results.push(actual);
        else if (call && name) {
          const outcome = record(args.outcome);
          results.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, isError: outcome.type === "failed", timestamp: projected.timestamp,
            content: [{ type: "text", text: str(outcome.output, str(outcome.answer)) }] });
        }
      }
      if (results.length && projected.stopReason === "stop") projected.stopReason = "toolUse";
      return [projected, ...results];
    });
    const artifacts = array(agent.steps).flatMap(step => {
      const action = record(record(step).action);
      if (action.type !== "execute") return [];
      return array(record(action.execute).effects).flatMap(value => {
        const effect = record(value);
        const file = effect.type === "artifact" || effect.type === "media" ? files.get(str(effect[str(effect.type)]).toLowerCase()) : undefined;
        return file ? [{ id: file.id, name: file.name, mime: file.mime, size: file.size, time: timestamp(agent.at) }] : [];
      });
    });
    const shovelers = array(agent.steps).flatMap(step => {
      const action = record(record(step).action);
      if (action.type !== "execute") return [];
      return array(record(action.execute).effects).flatMap(value => {
        const effect = record(value);
        if (effect.type !== "shoveler") return [];
        return [{ cards: array(record(effect.shoveler).cards).map(raw => shovelerCard(record(raw), files, timestamp(agent.at))) }];
      });
    });
    return { kind: "ox.native.turn", data: json({ turn, ...(artifacts.length ? { artifacts } : {}), ...(shovelers.length ? { shovelers } : {}) }), model };
  });
}

function shovelerCard(card: RecordValue, files: FileMap, modified: number) {
  const text = (key: string) => typeof card[key] === "string" && card[key] ? { [key]: card[key] as string } : {};
  const source = card.artifact;
  const reference = typeof source === "string" ? source : str(record(source).name, str(record(source).path).split("/").at(-1));
  const file = reference ? files.get(reference.toLowerCase()) : undefined;
  const artifact = file ? { name: file.name, path: file.id, kind: "file" as const, size: file.size, mime: file.mime, modified }
    : reference ? { name: reference, path: reference, kind: "file" as const, size: 0, deleted: true as const } : undefined;
  return { ...text("image"), ...text("title"), ...text("description"), ...text("badge"), ...(artifact ? { artifact } : {}) };
}

function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJSON).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.entries(record(value)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ":" + canonicalJSON(item)).join(",") + "}";
  return JSON.stringify(value);
}

function checksum(value: unknown, requested: unknown) {
  if (typeof requested !== "string") return false;
  const canonical = canonicalJSON(value);
  return bytesHash(Buffer.from(canonical)) === requested || bytesHash(Buffer.from(canonical.replaceAll("/", "\\/"))) === requested;
}

export function checkedEntries(turns: unknown[], checkpoint: unknown, files: FileMap, provider: string) {
  const entries = turnsEntries(turns, files, provider);
  let expected = entries.flatMap(entry => (entry.model ?? []) as Message[]);
  const state = record(checkpoint);
  if (state.schemaVersion === 1) {
    const index = turns.findIndex(turn => id(record(turn).id) === id(state.throughTurnID));
    if (index >= 0 && Array.isArray(state.messages) && checksum(state.messages, state.messagesDigest) && checksum(turns.slice(0, index + 1), state.transcriptPrefixDigest)) {
      const reset = state.messages.flatMap(message => wire(message, files, provider));
      expected = [...reset, ...entries.slice(index + 1).flatMap(entry => (entry.model ?? []) as Message[])];
      entries.splice(index + 1, 0, { kind: "pi.reset", head: "self", model: reset });
    }
  }
  return { entries, expected };
}

export function parseTurns(bytes: Buffer) {
  const lines = bytes.toString("utf8").split(/\r?\n/).filter(line => line.length);
  if (lines.length > 10000) throw new Error("The conversation exceeds the supported turn count");
  return lines.map(line => JSON.parse(line) as unknown);
}

function entriesFromZip(path: string) {
  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) { reject(error ?? new Error("Invalid Apple conversation archive")); return; }
      const entries = new Map<string, Buffer>(), keys = new Set<string>();
      let total = 0;
      const fail = (error: unknown) => { zip.close(); reject(error); };
      zip.on("error", fail);
      zip.on("end", () => resolve(entries));
      const buffer = (container: ZipFile, entry: Entry) => new Promise<Buffer>((ok, bad) => {
        container.openReadStream(entry, (error, stream) => {
          if (error || !stream) { bad(error); return; }
          const chunks: Buffer[] = [];
          stream.on("data", chunk => chunks.push(Buffer.from(chunk)));
          stream.once("error", bad);
          stream.once("end", () => ok(Buffer.concat(chunks)));
        });
      });
      zip.on("entry", (entry: Entry) => {
        const name = entry.fileName;
        const allowed = /^(?:chat\.json|conversation\.json|context\.json|turns\.jsonl|artifacts\/[^/\\:]+)$/.test(name);
        if (zip.entryCount > 256 || !allowed || keys.has(name.toLowerCase()) || entry.uncompressedSize > maxEntry ||
          total + entry.uncompressedSize > 256 * 1024 * 1024 || ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000) {
          fail(new Error("Invalid entry in the Apple conversation archive")); return;
        }
        total += entry.uncompressedSize;
        keys.add(name.toLowerCase());
        void buffer(zip, entry).then(bytes => { entries.set(name, bytes); zip.readEntry(); }, fail);
      });
      zip.readEntry();
    });
  });
}

export async function importApplePackage(path: string) {
  const archive = await entriesFromZip(path);
  const headerName = archive.has("conversation.json") ? "conversation.json" : "chat.json";
  const encoded = archive.get(headerName);
  if (!encoded || encoded.length > 1024 * 1024) throw new Error("Invalid Apple conversation header");
  const header = record(JSON.parse(encoded.toString()));
  if (header.packageVersion !== 1 || header.transcriptSchemaVersion !== 1 || !str(header.title)) throw new Error("Unsupported Apple conversation package");
  const files = array(header.files).map(record);
  if (files.length + 1 !== archive.size || new Set(files.map(file => file.path)).size !== files.length) throw new Error("Unexpected Apple conversation files");
  for (const file of files) {
    const bytes = archive.get(str(file.path));
    if (!bytes || bytes.length !== file.bytes || bytesHash(bytes) !== file.sha256) throw new Error("Apple conversation checksum mismatch");
  }
  const payload = archive.get("turns.jsonl");
  if (!payload) throw new Error("Apple conversation is missing its transcript");
  const turns = parseTurns(payload);
  if (!turns.length || turns.length !== header.turnCount) throw new Error("Invalid Apple conversation transcript");
  const state = archive.get("context.json");
  if ((!!state) !== header.hasContext || header.hasCompactedContext && !state) throw new Error("Apple conversation is missing its continuation context");
  const attachments = [...archive].filter(([name]) => name.startsWith("artifacts/")).map(([name, bytes]) => ({ name: name.slice(10), bytes }));
  if (attachments.length !== header.artifactCount) throw new Error("Invalid Apple attachment count");
  return {
    title: str(header.title), messages: turns.length, compacted: header.hasCompactedContext === true, services: array(header.serviceDomains).filter(value => typeof value === "string"), attachments,
    entries: (files: FileMap, provider: string) => checkedEntries(turns, state && JSON.parse(state.toString()), files, provider).entries,
  };
}
