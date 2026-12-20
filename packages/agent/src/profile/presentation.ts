import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { AgentDoc, type ConversationId, type Cursor, type EntryDraft, type EntryRecord, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { compatibilityConversationID, parseCompatibilityConversationID, ConversationFavorite, ConversationPresentation, ConversationReadState, type ConversationReference } from "./conversations";
import type { ConversationIndexCursor } from "./conversation-index";
import { ConversationApplicationMetadata } from "./install";
import type { ProfileRuntime } from "./runtime";
import { ProfileFileState } from "./file-store";

const context = BACKGROUND_CONTEXT;
export interface ApplicationAgentChange {
  model?: { modelId: string; provider?: string } | null;
  thinkingLevel?: ModelThinkingLevel | null;
}
export interface ApplicationPresentationChange {
  agent?: ApplicationAgentChange;
  metadata?: JsonObject;
  title?: string;
  favorite?: boolean;
  unread?: boolean;
  turns?: JsonValue[];
  created?: string[];
}
const reserved = new Set(["id", "profileID", "conversationID", "identity", "agent", "model", "title", "favorite", "unread", "read", "readState", "presentation", "isFavorite", "hasUnreadResponse", "lastReadEntryID"]);
function validate(change: ApplicationPresentationChange) {
  if (change.metadata !== undefined && (!change.metadata || Array.isArray(change.metadata) || typeof change.metadata !== "object" || Object.keys(change.metadata).some(key => reserved.has(key)))) {
    throw new Error("Application metadata cannot duplicate conversation identity or Pi choices");
  }
  if (change.title !== undefined && (typeof change.title !== "string" || change.title.length > 1024)) throw new Error("Invalid conversation title");
  if (change.favorite !== undefined && typeof change.favorite !== "boolean") throw new Error("Invalid conversation favorite");
  if (change.unread !== undefined && typeof change.unread !== "boolean") throw new Error("Invalid conversation unread state");
  if (change.turns !== undefined && (!Array.isArray(change.turns) || change.turns.some(turn => !turnID(turn)))) throw new Error("Presentation turns require stable IDs");
  if (change.created !== undefined && (!Array.isArray(change.created) || change.created.some(id => typeof id !== "string"))) throw new Error("Invalid created presentation turns");
  if (change.agent !== undefined) {
    if (!change.agent || typeof change.agent !== "object" || Object.keys(change.agent).some(key => !["model", "thinkingLevel"].includes(key))) throw new Error("Invalid application agent choices");
    if (change.agent.model != null && (!change.agent.model.modelId || typeof change.agent.model.modelId !== "string")) throw new Error("Invalid canonical model ID");
    if (change.agent.thinkingLevel != null && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(change.agent.thinkingLevel)) throw new Error("Invalid Pi thinking level");
  }
}
function turnID(turn: JsonValue | undefined): string | undefined {
  return turn && typeof turn === "object" && !Array.isArray(turn) && typeof turn.id === "string" && turn.id ? turn.id : undefined;
}
function presentedTurn(entry: EntryRecord): JsonValue | undefined {
  if (entry.kind !== "ox.native.presentation" && entry.kind !== "ox.native.turn") return undefined;
  return entry.data && typeof entry.data === "object" && !Array.isArray(entry.data) ? entry.data.turn : undefined;
}
function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function generationTexts(generations: JsonValue[]) {
  const texts = new Map<string, string[]>();
  for (const generation of generations) {
    const fields = objectValue(generation);
    const content = objectValue(fields?.assistantMessage)?.content;
    if (typeof fields?.id !== "string" || !Array.isArray(content)) continue;
    texts.set(fields.id, content.flatMap(block => {
      const text = objectValue(objectValue(block)?.text)?.text;
      return objectValue(block)?.type === "text" && typeof text === "string" ? [text] : [];
    }));
  }
  return texts;
}
function compactTurn(turn: JsonValue): JsonValue {
  const fields = objectValue(turn);
  const agent = objectValue(fields?.agent);
  if (!fields || !agent || !Array.isArray(agent.steps) || !Array.isArray(agent.generations)) return turn;
  const texts = generationTexts(agent.generations);
  let compacted = false;
  const steps = agent.steps.map(step => {
    const value = objectValue(step);
    if (value?.type !== "text" || typeof value.text !== "string" || typeof value.generation !== "string") return step;
    const index = texts.get(value.generation)?.indexOf(value.text) ?? -1;
    if (index < 0) return step;
    compacted = true;
    const { text: _, ...rest } = value;
    return { ...rest, generationTextIndex: index };
  });
  return compacted ? { ...fields, agent: { ...agent, steps } } : turn;
}
function isRunning(turn: JsonValue): boolean {
  const agent = turn && typeof turn === "object" && !Array.isArray(turn) ? turn.agent : undefined;
  const outcome = agent && typeof agent === "object" && !Array.isArray(agent) ? agent.outcome : undefined;
  return !!outcome && typeof outcome === "object" && !Array.isArray(outcome) && outcome.type === "running";
}
function withoutSupersededPresentation(entries: EntryRecord[]) {
  const presented = new Set<string>();
  return [...entries].reverse().filter(entry => {
    const key = turnID(presentedTurn(entry));
    if (!key) return true;
    const superseded = presented.has(key);
    presented.add(key);
    return !superseded || entry.kind !== "ox.native.presentation";
  }).reverse();
}
function canonicalJSON(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJSON(value[key]!)}`).join(",")}}`;
  return JSON.stringify(value);
}
async function ledger(tx: Tx, conversationID: ConversationId) {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId: conversationID }, 16, cursor);
    entries.push(...page.items); cursor = page.next;
  } while (cursor);
  return entries.reverse();
}
export interface ApplicationHistoryCursor {
  before: number;
  deferred: number[];
}
export interface ApplicationHistoryRequest {
  limit?: number;
  older?: ApplicationHistoryCursor;
}
const referenceDateEpochMs = 978_307_200_000;
const queuedTurnSlackMs = 60_000;
const queuedTurnDepth = 2;
const turnStartSlackMs = 60_000;
function presentedAt(entry: EntryRecord): number | undefined {
  const turn = presentedTurn(entry);
  const type = turn && typeof turn === "object" && !Array.isArray(turn) ? turn.type : undefined;
  const body = typeof type === "string" && turn && typeof turn === "object" && !Array.isArray(turn) ? turn[type] : undefined;
  const at = body && typeof body === "object" && !Array.isArray(body) ? body.at : undefined;
  return typeof at === "number" ? at * 1000 + referenceDateEpochMs : undefined;
}
function userTurns(entry: EntryRecord) {
  if (entry.kind === "pi.reset" || entry.kind === "pi.compaction") return { count: 0, startsAt: undefined };
  const messages = (entry.model ?? []).filter(message => message.role !== "system");
  const first = messages[0];
  return { count: messages.filter(message => message.role === "user").length, startsAt: first?.role === "user" ? first.timestamp : undefined };
}
function validHistory(request: ApplicationHistoryRequest) {
  if (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1)) throw new Error("History page size must be a positive integer");
  const older = request.older;
  if (older !== undefined && (!Number.isSafeInteger(older.before) || !Array.isArray(older.deferred) || older.deferred.some(id => !Number.isSafeInteger(id)))) throw new Error("Invalid history cursor");
}
async function historyPage(tx: Tx, conversationID: ConversationId, request: ApplicationHistoryRequest) {
  const { limit, older } = request;
  const query = { conversationId: conversationID, ...(older ? { maxEntryId: (older.before - 1) as EntryRecord["id"] } : {}) };
  const page: EntryRecord[] = [];
  const slack: EntryRecord[] = [];
  let users = 0, start: { id: number; at: number } | undefined, previousAt: number | undefined, previousTurns = 0, hasOlder = false;
  let cursor: Cursor | undefined;
  scan: do {
    const scanned = await tx.scanEntries(query, 16, cursor);
    for (const entry of scanned.items) {
      const turns = userTurns(entry);
      if (!start) {
        page.push(entry);
        users += turns.count;
        if (limit !== undefined && turns.startsAt !== undefined && users >= limit) start = { id: entry.id, at: turns.startsAt };
        continue;
      }
      if (presentedTurn(entry)) { slack.push(entry); continue; }
      if (entry.model?.length) hasOlder = true;
      if (turns.startsAt === undefined) continue;
      previousAt = turns.startsAt;
      if (++previousTurns === queuedTurnDepth) break scan;
    }
    cursor = scanned.next;
  } while (cursor);
  const carried: EntryRecord[] = [];
  for (const id of older?.deferred ?? []) {
    const found = await tx.scanEntries({ conversationId: conversationID, minEntryId: id as EntryRecord["id"], maxEntryId: id as EntryRecord["id"] }, 1);
    if (found.items[0]) carried.push(found.items[0]);
  }
  const candidates = new Map<number, EntryRecord>();
  for (const entry of [...page, ...slack, ...carried]) candidates.set(entry.id, entry);
  if (!start || !hasOlder) return { entries: withoutSupersededPresentation([...candidates.values()].sort((a, b) => a.id - b.id)), older: null };
  const cut = (previousAt ?? start.at) - queuedTurnSlackMs;
  const deferred: number[] = [];
  const entries = [...candidates.values()].filter(entry => {
    const at = presentedAt(entry);
    if (at === undefined) return true;
    if (at < start.at + turnStartSlackMs) deferred.push(entry.id);
    return at >= cut;
  }).sort((a, b) => a.id - b.id);
  return { entries: withoutSupersededPresentation(entries), older: { before: start.id, deferred: deferred.sort((a, b) => a - b) } satisfies ApplicationHistoryCursor };
}
async function storedTurns(tx: Tx, conversationID: ConversationId, wanted: Set<string>) {
  const turns = new Map<string, JsonValue>();
  let latest: number | null = null;
  let cursor: Cursor | undefined;
  let size = wanted.size ? 2 : 1;
  do {
    const page = await tx.scanEntries({ conversationId: conversationID }, size, cursor);
    size = 16;
    latest ??= page.items[0]?.id ?? null;
    for (const entry of page.items) {
      const turn = presentedTurn(entry);
      const key = turnID(turn);
      if (key && wanted.has(key) && !turns.has(key)) turns.set(key, turn!);
    }
    cursor = turns.size < wanted.size ? page.next : undefined;
  } while (cursor);
  return { turns, latest };
}
async function presentation(tx: Tx, id: ConversationId, change: ApplicationPresentationChange, latest: number | null, visible?: boolean, mergeMetadata = false) {
  const state = await tx.doc(ConversationPresentation, id);
  if (visible !== undefined) state.visible = visible;
  if (change.title !== undefined) state.title = change.title;
  if (change.metadata !== undefined) {
    const metadata = await tx.doc(ConversationApplicationMetadata, id);
    const previous = mergeMetadata ? metadata.fields :
      Object.fromEntries(Object.entries(metadata.fields).filter(([key]) => ["nativeProviderID", "nativeReasoningEffort"].includes(key)));
    metadata.fields = { ...previous, ...change.metadata };
  }
  if (change.favorite !== undefined) (await tx.doc(ConversationFavorite, id)).favorite = change.favorite;
  if (change.unread !== undefined) (await tx.doc(ConversationReadState, id)).lastReadEntryID = change.unread ? null : latest;
}
export class ApplicationPresentation {
  private runtime: ProfileRuntime;

  constructor(runtime: ProfileRuntime) {
    this.runtime = runtime;
  }
  async list(limit = 100, cursor?: ConversationIndexCursor) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Page size must be between 1 and 100");
    const { index } = this.runtime;
    const page = await index.page(limit, cursor);
    const items = await Promise.all(page.rows.map(async row => {
      const id = row.id as ConversationId;
      try {
        const { item, favorite } = await this.summary(id, async fields => index.checkedAt(id, row, fields));
        if (favorite !== row.pinned) index.refresh(id);
        return item.lastMessageAt === undefined ? [] : [item];
      } catch {
        index.refresh(id);
        return [];
      }
    }));
    return { items: items.flat(), next: page.next };
  }
  async find(reference: ConversationReference) {
    const id = this.runtime.conversations.id(reference);
    const { item, visible } = await this.summary(id, fields => this.runtime.index.indexedAt(id, fields));
    return { item: visible ? item ?? null : null };
  }
  private async summary(id: ConversationId, lastMessageAt: (fields: JsonObject | undefined) => Promise<number | undefined>) {
    const { conversations, harness } = this.runtime;
    const [state, metadata] = await Promise.all([
      conversations.metadata(conversations.reference(id)),
      harness.snapshot(ConversationApplicationMetadata, id, context),
    ]);
    const at = await lastMessageAt(metadata?.fields);
    const item = { reference: state.reference, presentation: state.presentation, favorite: state.favorite, unread: state.unread,
      agent: { model: state.agent?.model, thinkingLevel: state.agent?.thinkingLevel }, metadata: metadata?.fields ?? {}, lastMessageAt: at, latestEntryID: state.latestEntryID };
    return { item, favorite: state.favorite, visible: state.presentation?.visible === true };
  }
  private async agentChange(tx: Tx, id: ConversationId, change: ApplicationAgentChange, requireIdle: boolean) {
    const state = await tx.doc(AgentDoc, id);
    const provider = state.model?.provider.startsWith("ox-native:") ? state.model.provider
      : change.model?.provider?.startsWith("ox-native:") ? change.model.provider : `ox-native:${this.runtime.conversations.profileID}:${id}`;
    const model = change.model === undefined ? state.model : change.model === null ? undefined : { provider, modelId: change.model.modelId };
    const thinkingLevel = change.thinkingLevel === undefined ? state.thinkingLevel : change.thinkingLevel ?? undefined;
    const changed = state.model?.provider !== model?.provider || state.model?.modelId !== model?.modelId || state.thinkingLevel !== thinkingLevel;
    if (requireIdle && changed) {
      for (const status of ["pending", "running", "waiting", "completing"] as const) {
        if ((await tx.scanTasks({ conversationId: id, status }, 1)).items.length) throw new Error("Conversation must be idle to change model choices");
      }
    }
    if (model === undefined) delete state.model; else state.model = model;
    if (thinkingLevel === undefined) delete state.thinkingLevel; else state.thinkingLevel = thinkingLevel;
  }
  async create(change: ApplicationPresentationChange & { entries?: EntryDraft[] }, delegation?: { parent: ConversationReference }) {
    validate(change);
    if (change.entries !== undefined && (!Array.isArray(change.entries) || change.entries.some(entry => !entry.kind || (entry.head !== undefined && entry.head !== "self") || entry.edits !== undefined))) throw new Error("New conversations require current entries without foreign database IDs");
    const frozen = JSON.parse(JSON.stringify(change)) as typeof change;
    const parentID = delegation && this.runtime.conversations.id(delegation.parent);
    const profileID = this.runtime.conversations.profileID;
    const conversation = await this.runtime.harness.createConversation({ ownership: { kind: "ownerless" }, init: async (tx, id) => {
      let metadata = frozen.metadata ?? {};
      if (parentID !== undefined) {
        if (!(await tx.doc(ConversationPresentation, parentID)).visible) throw new Error("The parent conversation is unavailable");
        const parent = await tx.doc(ConversationApplicationMetadata, parentID);
        if (typeof parent.fields.parentConversationID === "string") throw new Error("A child conversation cannot start another child");
        const childID = compatibilityConversationID(profileID, id);
        const children = Array.isArray(parent.fields.childConversationIDs) ? parent.fields.childConversationIDs : [];
        parent.fields.childConversationIDs = [...children, childID];
        metadata = { ...metadata, parentConversationID: compatibilityConversationID(profileID, parentID) };
      }
      if (frozen.agent) await this.agentChange(tx, id, frozen.agent, false);
      let latest: number | null = null;
      for (const entry of frozen.entries ?? []) latest = (await tx.appendEntry(id, entry)).id;
      if (latest === null) latest = (await tx.appendEntry(id, { kind: "ox.native.presentation", data: {} })).id;
      await presentation(tx, id, { metadata, title: frozen.title ?? "", favorite: frozen.favorite ?? false, unread: frozen.unread ?? false }, latest, true);
    } }, context);
    const reference = this.runtime.conversations.reference(conversation.id);
    try { await this.runtime.files.createConversation(conversation.id); }
    catch (error) {
      if (delegation) await this.delete(reference);
      throw error;
    }
    return { conversationID: conversation.id, reference };
  }
  async populate(reference: ConversationReference, entries: EntryDraft[]) {
    await this.append(reference, entries, async (tx, id) => {
      if ((await ledger(tx, id)).some(entry => entry.model?.length)) throw new Error("Only an empty conversation can receive imported turns");
    });
  }
  async record(reference: ConversationReference, entries: EntryDraft[], once = false) {
    await this.append(reference, entries, async (tx, id) => {
      for (const status of ["pending", "running", "waiting", "completing"] as const) {
        if ((await tx.scanTasks({ conversationId: id, status }, 1)).items.length) throw new Error("Conversation must be idle to record turns");
      }
    }, once);
  }
  private async append(reference: ConversationReference, entries: EntryDraft[], admit: (tx: Tx, id: ConversationId) => Promise<void>, once = false) {
    if (!Array.isArray(entries) || entries.some(entry => entry.kind !== "ox.native.turn" || entry.head !== undefined || entry.edits !== undefined)) throw new Error("Imported entries require native turns without foreign identities");
    await this.runtime.prepareConversation(reference);
    const id = this.runtime.conversations.id(reference), conversation = await this.runtime.harness.conversation(id, context);
    if (!conversation) throw new Error("Conversation not found");
    const frozen = JSON.parse(JSON.stringify(entries)) as EntryDraft[];
    await conversation.commit(async tx => {
      await admit(tx, id);
      if (once && !(await tx.doc(ConversationPresentation, id)).visible) throw new Error("Conversation is no longer visible");
      const keys = new Set((once ? frozen : []).flatMap(entry => {
        const key = turnID(objectValue(entry.data)?.turn);
        return key ? [key] : [];
      }));
      const recorded = once ? (await storedTurns(tx, id, keys)).turns : new Map<string, JsonValue>();
      let latest: number | null = null;
      for (const entry of frozen) {
        const key = turnID(objectValue(entry.data)?.turn);
        if (once && (!key || recorded.has(key))) continue;
        latest = (await tx.appendEntry(id, entry)).id;
        if (once && key) recorded.set(key, objectValue(entry.data)!.turn!);
      }
      if (latest !== null || !once) await presentation(tx, id, { unread: false }, latest, true);
    }, context);
  }
  async load(reference: ConversationReference, history?: ApplicationHistoryRequest) {
    if (history) validHistory(history);
    await this.runtime.prepareConversation(reference);
    const id = this.runtime.conversations.id(reference);
    const conversation = await this.runtime.harness.conversation(id, context);
    if (!conversation) throw new Error("Conversation not found");
    const [state, metadata, loaded] = await Promise.all([
      this.runtime.conversations.metadata(reference),
      this.runtime.harness.snapshot(ConversationApplicationMetadata, id, context),
      this.runtime.harness.commit(async tx => history ? historyPage(tx, id, history) : { entries: withoutSupersededPresentation(await ledger(tx, id)) }, context),
    ]);
    return { ...state, metadata: metadata?.fields ?? {}, ...loaded };
  }
  async save(reference: ConversationReference, change: ApplicationPresentationChange, options?: { mergeMetadata?: boolean }) {
    validate(change);
    const frozen = JSON.parse(JSON.stringify(change)) as ApplicationPresentationChange;
    if (frozen.turns !== undefined) await this.runtime.prepareConversation(reference);
    const id = this.runtime.conversations.id(reference);
    const conversation = await this.runtime.harness.conversation(id, context);
    if (!conversation) throw new Error("Conversation not found");
    await conversation.commit(async tx => {
      if (frozen.agent) await this.agentChange(tx, id, frozen.agent, true);
      const created = new Set(frozen.created ?? []);
      const found = await storedTurns(tx, id, new Set((frozen.turns ?? []).map(turn => turnID(turn)!).filter(key => !created.has(key))));
      const turns = found.turns;
      let latest = found.latest;
      for (const turn of frozen.turns ?? []) {
        const key = turnID(turn)!;
        const compact = compactTurn(turn);
        const stored = turns.get(key), encoded = canonicalJSON(compact);
        if (stored !== undefined) {
          const previous = canonicalJSON(compactTurn(stored));
          if (previous === encoded || (isRunning(turn) && encoded.length < previous.length * 2)) continue;
        }
        latest = (await tx.appendEntry(id, { kind: "ox.native.presentation", data: { turn: compact } })).id;
        turns.set(key, compact);
      }
      await presentation(tx, id, frozen, latest, undefined, options?.mergeMetadata);
    }, context);
  }
  async delete(reference: ConversationReference) {
    const id = this.runtime.conversations.id(reference);
    const conversation = await this.runtime.harness.conversation(id, context);
    if (!conversation) throw new Error("Conversation not found");
    await conversation.commit(async tx => {
      const field = (await tx.doc(ConversationApplicationMetadata, id)).fields.parentConversationID;
      const profileID = this.runtime.conversations.profileID;
      const parent = typeof field === "string" ? parseCompatibilityConversationID(profileID, field) : undefined;
      if (parent !== undefined && parent !== id && await tx.conversation(parent)) {
        const owner = (await tx.doc(ConversationApplicationMetadata, parent)).fields;
        if (Array.isArray(owner.childConversationIDs)) {
          const child = compatibilityConversationID(profileID, id).toLowerCase();
          owner.childConversationIDs = owner.childConversationIDs.filter(value => typeof value !== "string" || value.toLowerCase() !== child);
        }
      }
      (await tx.doc(ConversationPresentation, id)).visible = false;
      if (this.runtime.files.physical) {
        const state = await tx.doc(ProfileFileState);
        if (!state.deletedConversations.includes(id)) state.deletedConversations.push(id);
      }
    }, context);
    await conversation.abort(context, { background: true });
    await this.runtime.files.deleteConversation(id);
    await this.runtime.search.remove(id);
  }
}
