import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId, Cursor, EntryId, EntryQuery, EntryRecord, Harness } from "@earendil-works/pi-durable";
import type { SqliteDatabase, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { ConversationPresentation, type ConversationReference, type OxConversations } from "./conversations";

const context = BACKGROUND_CONTEXT;
const table = "ox_conversation_search";
const blockLimit = 16_384;
const toolResultLimit = 4_096;
const toolCallLimit = 1_024;
const rowLimit = 32_768;
const messageLimit = 4_000;
const pageMessages = 20;
const startDelayMs = 3_000;
const commitDelayMs = 1_000;

export type MessageRole = "user" | "assistant" | "tool";
export interface EntryText { role: MessageRole; at: number | null; text: string }
export interface ConversationSearchQuery {
  query: string;
  conversation?: ConversationId;
  role?: MessageRole;
  after?: number;
  before?: number;
  limit?: number;
}

function clip(text: string, limit: number) {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}
function messageParts(message: Message): string[] {
  if (message.role === "system") return [];
  if (typeof message.content === "string") return [clip(message.content, blockLimit)];
  return message.content.flatMap(block => {
    if (block.type === "text") return [clip(block.text, message.role === "toolResult" ? toolResultLimit : blockLimit)];
    if (block.type !== "toolCall") return [];
    const values = Object.values(block.arguments ?? {}).flatMap(value => value == null ? [] : [typeof value === "string" ? value : JSON.stringify(value)]);
    return [clip([block.name, ...values].join(" "), toolCallLimit)];
  });
}
export function entryText(entry: EntryRecord): EntryText | undefined {
  if (entry.kind === "pi.reset" || entry.kind === "pi.compaction") return undefined;
  const messages = (entry.model ?? []).filter(message => message.role !== "system");
  const text = clip(messages.flatMap(messageParts).filter(part => part.trim()).join("\n"), rowLimit);
  if (!text) return undefined;
  const role = messages.some(message => message.role === "user") ? "user" : messages.some(message => message.role === "assistant") ? "assistant" : "tool";
  const at = messages[0]!.timestamp;
  return { role, at: Number.isFinite(at) && at > 0 ? at : null, text };
}
const isoTime = (at: number | null) => at === null ? null : new Date(at).toISOString();

export class ConversationSearch {
  private harness: Harness;
  private database: SqliteDatabase;
  private conversations: OxConversations;
  private onReport: (error: unknown) => void;
  private progress?: Map<ConversationId, EntryId>;
  private dirty = new Set<ConversationId>();
  private working?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private lifecycle: "dormant" | "live" | "closed" = "dormant";
  private detach: () => void;

  constructor(harness: Harness, database: SqliteDatabase, conversations: OxConversations, onReport: (error: unknown) => void) {
    this.harness = harness;
    this.database = database;
    this.conversations = conversations;
    this.onReport = onReport;
    const observation = harness.observeCommits({ advance: publication => {
      for (const change of publication.changes) if (change.type === "entry") this.dirty.add(change.value.conversationId);
      if (this.lifecycle === "live" && this.dirty.size) this.schedule(commitDelayMs);
    }, end: () => {} });
    this.detach = () => observation.detach();
  }

  start() {
    if (this.lifecycle !== "dormant") return;
    this.lifecycle = "live";
    this.schedule(startDelayMs);
  }

  async close() {
    this.lifecycle = "closed";
    this.detach();
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.working;
  }

  async remove(id: ConversationId) {
    try {
      await this.working;
      if (!this.progress) return;
      await this.database.run(`DELETE FROM ${table} WHERE conversation_id = ?`, id);
      this.progress.delete(id);
    } catch (error) { this.onReport(error); }
  }

  async search(options: ConversationSearchQuery) {
    const started = Date.now();
    const terms = [...new Set(options.query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 16);
    if (!terms.length) throw new Error("Search query must not be empty");
    const limit = options.limit ?? 10;
    while (this.lifecycle !== "closed" && (this.working || this.dirty.size || !this.progress)) {
      await this.sync();
      if (!this.progress) throw new Error("Conversation search is unavailable; search conversations/**/turns.jsonl with ox.fs.grep instead");
    }
    const where = terms.map(() => "text LIKE ? ESCAPE '\\'");
    const parameters: SqliteValue[] = [terms[0]!, ...terms.map(term => `%${term.replace(/[\\%_]/g, "\\$&")}%`)];
    if (options.conversation !== undefined) { where.push("conversation_id = ?"); parameters.push(options.conversation); }
    if (options.role !== undefined) { where.push("role = ?"); parameters.push(options.role); }
    if (options.after !== undefined) { where.push("at >= ?"); parameters.push(options.after); }
    if (options.before !== undefined) { where.push("at < ?"); parameters.push(options.before); }
    parameters.push(limit * 3);
    const rows = await this.database.all<{ conversation: number; entry: number; role: MessageRole; at: number | null; snippet: string }>(
      `SELECT conversation_id AS conversation, entry_id AS entry, role, at, substr(text, max(1, instr(lower(text), ?) - 80), 320) AS snippet
       FROM ${table} WHERE ${where.join(" AND ")} ORDER BY entry_id DESC LIMIT ?`, ...parameters);
    const titles = new Map<number, string | undefined>();
    const seen = new Set<number>();
    const results = [];
    for (const row of rows) {
      if (results.length >= limit || seen.has(row.entry)) continue;
      const id = row.conversation as ConversationId;
      if (!titles.has(id)) {
        const visible = await this.conversations.visible(this.conversations.reference(id));
        titles.set(id, visible ? (await this.harness.snapshot(ConversationPresentation, id, context))?.title ?? "" : undefined);
      }
      const title = titles.get(id);
      if (title === undefined) continue;
      seen.add(row.entry);
      results.push({ conversationID: id, entryId: String(row.entry), role: row.role, at: isoTime(row.at), title, snippet: row.snippet.replace(/\s+/g, " ").trim() });
    }
    console.info(`ConversationSearch.search results=${results.length} candidates=${rows.length} terms=${terms.length} scan=${terms.some(term => Array.from(term).length >= 3) ? "index" : "full"} ms=${Date.now() - started}`);
    return { results };
  }

  async read(reference: ConversationReference, options: { after?: EntryId; around?: EntryId }) {
    const id = this.conversations.id(reference);
    const conversation = await this.conversations.visible(reference) ? await this.harness.conversation(id, context) : undefined;
    if (!conversation) throw new Error("Conversation not found");
    const collect = async (query: Omit<EntryQuery, "conversationId">, limit: number) => {
      const found: { id: string; role: MessageRole; text: string; at: string | null }[] = [];
      let cursor: Cursor | undefined;
      do {
        const page = await conversation.entries(query, 16, cursor, context);
        for (const entry of page.items) {
          const text = entryText(entry);
          if (text && found.length < limit) found.push({ id: String(entry.id), role: text.role, text: clip(text.text, messageLimit), at: isoTime(text.at) });
        }
        cursor = found.length < limit ? page.next : undefined;
      } while (cursor);
      return found;
    };
    const { after, around } = options;
    const messages = around === undefined
      ? (await collect({ order: "descending", ...(after === undefined ? {} : { minEntryId: (after + 1) as EntryId }) }, pageMessages)).reverse()
      : [...(await collect({ order: "descending", maxEntryId: around }, pageMessages / 2)).reverse(),
        ...await collect({ order: "ascending", minEntryId: (around + 1) as EntryId }, pageMessages / 2)];
    return { title: (await this.harness.snapshot(ConversationPresentation, id, context))?.title ?? "", messages,
      cursor: messages.at(-1)?.id ?? (after === undefined ? null : String(after)) };
  }

  private schedule(delay: number) {
    if (this.timer !== undefined || this.working) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.sync(); }, delay);
  }

  private sync() {
    this.working ??= this.work().catch(error => this.onReport(error)).finally(() => {
      this.working = undefined;
      if (this.lifecycle === "live" && this.dirty.size) this.schedule(commitDelayMs);
    });
    return this.working;
  }

  private async work() {
    const started = Date.now();
    const progress = this.progress ?? await this.load();
    let conversations = 0, rows = 0, failures = 0;
    while (this.dirty.size && this.lifecycle !== "closed") {
      const id = this.dirty.values().next().value!;
      this.dirty.delete(id);
      try {
        rows += await this.index(id, progress);
        conversations += 1;
      } catch (error) {
        failures += 1;
        this.onReport(error);
      }
    }
    if (rows || failures) console.info(`ConversationSearch.index conversations=${conversations} rows=${rows} failures=${failures} ms=${Date.now() - started}`);
  }

  private async load() {
    const started = Date.now();
    await this.database.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(conversation_id UNINDEXED, entry_id UNINDEXED, role UNINDEXED, at UNINDEXED, text, tokenize='trigram', detail=none)`);
    const indexed = await this.database.all<{ conversation: number; entry: number }>(`SELECT conversation_id AS conversation, max(entry_id) AS entry FROM ${table} GROUP BY conversation_id`);
    const progress = new Map(indexed.map(row => [row.conversation as ConversationId, row.entry as EntryId]));
    let cursor: Cursor | undefined;
    do {
      const page = await this.harness.commit(tx => tx.scanConversations({ order: "descending" }, 100, cursor), context);
      for (const record of page.items) this.dirty.add(record.id);
      cursor = page.next;
    } while (cursor);
    for (const id of progress.keys()) this.dirty.add(id);
    this.progress = progress;
    console.info(`ConversationSearch.load indexed=${progress.size} conversations=${this.dirty.size} ms=${Date.now() - started}`);
    return progress;
  }

  private async index(id: ConversationId, progress: Map<ConversationId, EntryId>) {
    const conversation = await this.conversations.visible(this.conversations.reference(id)) ? await this.harness.conversation(id, context) : undefined;
    if (!conversation) {
      if (progress.delete(id)) await this.database.run(`DELETE FROM ${table} WHERE conversation_id = ?`, id);
      return 0;
    }
    const last = progress.get(id);
    const query = { order: "ascending" as const, ...(last === undefined ? {} : { minEntryId: (last + 1) as EntryId }) };
    let cursor: Cursor | undefined;
    let count = 0;
    do {
      const page = await conversation.entries(query, 16, cursor, context);
      const rows = page.items.flatMap(entry => {
        const text = entryText(entry);
        return text ? [{ entry: entry.id, ...text }] : [];
      });
      if (rows.length) {
        await this.database.transaction(async tx => {
          for (const row of rows) await tx.run(`INSERT INTO ${table}(conversation_id, entry_id, role, at, text) VALUES (?, ?, ?, ?, ?)`, id, row.entry, row.role, row.at, row.text);
        });
      }
      const newest = page.items.at(-1)?.id;
      if (newest !== undefined) progress.set(id, newest);
      count += rows.length;
      cursor = this.lifecycle === "closed" ? undefined : page.next;
    } while (cursor);
    return count;
  }
}
