import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, defineDoc, type ConversationId, type Cursor, type EntryId, type Harness } from "@earendil-works/pi-durable";
import { ProfileFileState } from "./file-store";

export interface ConversationReference { readonly profileID: string; readonly conversationID: ConversationId }
export interface ConversationListCursor { readonly profileID: string; readonly pi: Cursor }
export interface ConversationHistoryCursor extends ConversationReference { readonly pi: Cursor }
export interface PresentationChange { title?: string; visible?: boolean; favorite?: boolean }

export function compatibilityConversationID(profileID: string, conversationID: number) {
  const prefix = profileID.replaceAll("-", "").slice(0, 16).toUpperCase();
  return (prefix + conversationID.toString(16).padStart(16, "0").toUpperCase())
    .replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
}

export function parseCompatibilityConversationID(profileID: string, id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return;
  const text = id.replaceAll("-", "").toUpperCase();
  if (!text.startsWith(profileID.replaceAll("-", "").slice(0, 16).toUpperCase())) return;
  const number = Number.parseInt(text.slice(16), 16);
  if (Number.isSafeInteger(number)) return number as ConversationId;
}

const checkpointWhen = (_: unknown, __: unknown, info: { deltasSinceBase: number }) => info.deltasSinceBase >= 31;
export const ConversationPresentation = defineDoc<{ title: string; visible: boolean }>({
  kind: "ox.conversation.presentation", version: 1, scope: "conversation", history: "latest", fork: "current",
  initial: () => ({ title: "", visible: false }), checkpointWhen,
});
export const ConversationFavorite = defineDoc<{ favorite: boolean }>({
  kind: "ox.conversation.favorite", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ favorite: false }), checkpointWhen,
});
export const ConversationReadState = defineDoc<{ lastReadEntryID: number | null }>({
  kind: "ox.conversation.read", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ lastReadEntryID: null }), checkpointWhen,
});
const context = BACKGROUND_CONTEXT;
function pageSize(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Page size must be between 1 and 100");
  return limit;
}

export class OxConversations {
  readonly profileID: string;
  private harness: Harness;
  private ready: () => void;
  private prepare: (reference: ConversationReference) => Promise<void>;
  private transcriptSizes = new Map<ConversationId, { newest: EntryId; bytes: number }>();
  private transcriptText?: { id: ConversationId; newest: EntryId; text: string };

  constructor(profileID: string, harness: Harness, ready: () => void, prepare: (reference: ConversationReference) => Promise<void> = async () => {}) {
    this.profileID = profileID;
    this.harness = harness;
    this.ready = ready;
    this.prepare = prepare;
  }

  reference(conversationID: ConversationId): ConversationReference {
    const reference = { profileID: this.profileID, conversationID };
    this.id(reference);
    return reference;
  }
  id(reference: ConversationReference): ConversationId {
    if (reference.profileID !== this.profileID) throw new Error("Conversation Profile mismatch");
    if (!Number.isSafeInteger(reference.conversationID) || reference.conversationID < 0) throw new Error("Invalid Pi conversation ID");
    this.ready();
    return reference.conversationID;
  }
  private async handle(reference: ConversationReference) {
    const id = this.id(reference);
    if ((await this.harness.snapshot(ProfileFileState, context))?.deletedConversations.includes(id)) throw new Error("Conversation not found");
    const conversation = await this.harness.conversation(id, context);
    if (!conversation) throw new Error("Conversation not found");
    return conversation;
  }

  async present(reference: ConversationReference, change: PresentationChange = { visible: true }) {
    const conversation = await this.handle(reference);
    if (change.title !== undefined && (typeof change.title !== "string" || change.title.length > 1024)) throw new Error("Invalid conversation title");
    if (change.visible !== undefined && typeof change.visible !== "boolean") throw new Error("Invalid conversation visibility");
    if (change.favorite !== undefined && typeof change.favorite !== "boolean") throw new Error("Invalid conversation favorite");
    await conversation.commit(async tx => {
      const presentation = await tx.doc(ConversationPresentation, conversation.id);
      if (change.title !== undefined) presentation.title = change.title;
      if (change.visible !== undefined) presentation.visible = change.visible;
      if (change.favorite !== undefined) (await tx.doc(ConversationFavorite, conversation.id)).favorite = change.favorite;
    }, context);
  }

  async markRead(reference: ConversationReference, entryID: EntryId | null) {
    const conversation = await this.handle(reference);
    if (entryID !== null) {
      if (!Number.isSafeInteger(entryID) || entryID < 0) throw new Error("Invalid read entry ID");
      const page = await conversation.entries({ minEntryId: entryID, maxEntryId: entryID }, 1, undefined, context);
      if (!page.items.length) throw new Error("Read entry is not visible in this conversation");
    }
    await conversation.commit(async tx => { (await tx.doc(ConversationReadState, conversation.id)).lastReadEntryID = entryID; }, context);
  }

  async visible(reference: ConversationReference) {
    const id = this.id(reference);
    const [files, presentation] = await Promise.all([this.harness.snapshot(ProfileFileState, context), this.harness.snapshot(ConversationPresentation, id, context)]);
    return presentation?.visible === true && !files?.deletedConversations.includes(id);
  }

  async metadata(reference: ConversationReference) {
    const conversation = await this.handle(reference);
    const [{ record, newest }, presentation, favorite, readState, agent] = await Promise.all([
      this.harness.commit(async tx => ({ record: await tx.conversation(conversation.id), newest: await tx.latestEntryId(conversation.id) }), context),
      this.harness.snapshot(ConversationPresentation, conversation.id, context),
      this.harness.snapshot(ConversationFavorite, conversation.id, context),
      this.harness.snapshot(ConversationReadState, conversation.id, context),
      this.harness.snapshot(AgentDoc, conversation.id, context),
    ]);
    return { reference: this.reference(conversation.id), record, presentation,
      favorite: favorite?.favorite ?? false, readState: readState ?? { lastReadEntryID: null }, agent, latestEntryID: newest ?? null,
      unread: newest !== undefined && (readState?.lastReadEntryID ?? -1) < newest };
  }

  async list(limit = 100, cursor?: ConversationListCursor) {
    const page = await this.references(limit, cursor);
    return { items: await Promise.all(page.items.map(reference => this.metadata(reference))), next: page.next };
  }

  async references(limit = 100, cursor?: ConversationListCursor) {
    if (cursor && cursor.profileID !== this.profileID) throw new Error("Conversation list Profile mismatch");
    this.ready();
    const page = await this.harness.commit(tx => tx.scanConversations({}, pageSize(limit), cursor?.pi), context);
    const deleted = (await this.harness.snapshot(ProfileFileState, context))?.deletedConversations ?? [];
    const candidates = page.items.filter(record => !deleted.includes(record.id));
    const presentations = await Promise.all(candidates.map(record => this.harness.snapshot(ConversationPresentation, record.id, context)));
    return { items: candidates.filter((_, index) => presentations[index]?.visible).map(record => this.reference(record.id)),
      next: page.next ? { profileID: this.profileID, pi: page.next } : undefined };
  }

  async transcriptBytes(reference: ConversationReference) {
    await this.prepare(reference);
    const conversation = await this.handle(reference);
    const newest = await this.harness.commit(tx => tx.latestEntryId(conversation.id), context);
    if (newest === undefined) return 0;
    const cached = this.transcriptSizes.get(conversation.id);
    if (cached?.newest === newest) return cached.bytes;
    const encoder = new TextEncoder();
    const measured = cached && cached.newest < newest ? cached : undefined;
    const range = measured ? { minEntryId: (measured.newest + 1) as EntryId } : {};
    let bytes = measured?.bytes ?? 0;
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries(range, 100, cursor, context);
      for (const entry of page.items) bytes += encoder.encode(JSON.stringify(entry)).length + 1;
      cursor = page.next;
    } while (cursor);
    this.transcriptSizes.set(conversation.id, { newest, bytes });
    return bytes;
  }

  async transcript(reference: ConversationReference, maxBytes: number) {
    await this.prepare(reference);
    const conversation = await this.handle(reference);
    const newest = await this.harness.commit(tx => tx.latestEntryId(conversation.id), context);
    if (newest === undefined) return "";
    if (this.transcriptText?.id === conversation.id && this.transcriptText.newest === newest) return this.transcriptText.text;
    const encoder = new TextEncoder();
    const lines: string[] = [];
    let bytes = 0;
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries({}, 100, cursor, context);
      for (const entry of page.items) {
        const line = JSON.stringify(entry);
        bytes += encoder.encode(line).length + 1;
        if (bytes > maxBytes) return undefined;
        lines.push(line);
      }
      cursor = page.next;
    } while (cursor);
    const text = lines.reverse().join("\n") + "\n";
    this.transcriptText = { id: conversation.id, newest, text };
    this.transcriptSizes.set(conversation.id, { newest, bytes });
    return text;
  }

  async history(reference: ConversationReference, limit = 100, cursor?: ConversationHistoryCursor) {
    this.id(reference);
    if (cursor && (cursor.profileID !== reference.profileID || cursor.conversationID !== reference.conversationID)) {
      throw new Error("Conversation history cursor scope mismatch");
    }
    pageSize(limit);
    await this.prepare(reference);
    const conversation = await this.handle(reference);
    const page = await conversation.entries({}, limit, cursor?.pi, context);
    return { reference: this.reference(conversation.id), order: "newest-first" as const, items: page.items,
      next: page.next ? { ...this.reference(conversation.id), pi: page.next } : undefined };
  }
}
