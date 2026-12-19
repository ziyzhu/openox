import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AssistantMessage, Message as ModelMessage, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { compatibilityConversationID, parseCompatibilityConversationID, type TurnState } from "@openox/agent";
import type { ContextLayout } from "@openox/protocol/context-layout";
import type { Providers } from "../../Windows/Main/providers";
import { modelChoice } from "../ModelProviders/ProviderDefinition";
import { stepSummary, storedTrace, type RecordedTrace } from "./InvocationPreview";
import type { AgentChoice, AgentList, AgentSelection, Attachment, Conversation, ConversationAgent, FollowIntent, Message, Profile, QueuedMessage, Service, Shoveler, SkillInvocation, StepDetail, Thinking, TurnEnding, Withdrawal } from "../../Windows/Shared/contracts";
import { Log, LogContext, errorText } from "../../Diagnostics/Logging";
import type { ToolCall, ToolOutcome } from "../Durable/DurableAgentHost";
import { importName } from "../Profile/ProfileRepository+Files";
import { DurableProfileStore, ProfileFiles, type ConversationReference, type FileRecord, type Session } from "../Durable/DurableProfileStore";
import type { JSONObject } from "../Durable/DurableRuntime";
import type { RemoteMCPFile } from "../Services/MCP/RemoteMCPAttachments";
import { bytesHash } from "../Storage/StorageRoot";
import type { ChildConversations } from "./ChildConversations";
import { BackgroundExecutions, followUpEntryKind, type BackgroundOutcome, type BackgroundRequest, type BackgroundRun } from "./BackgroundExecutions";
import { OxFunctionError } from "../VM/OxFunctionError";
import { contextFill, conversationUsage } from "./ConversationUsage";
import { ConversationSubmissionQueue } from "./ConversationSubmissionQueue";
import { DurableMessageCodec, mime } from "../Durable/DurableMessageCodec";
import { pageFailureNote, pageSource } from "../Services/Web/WebFunctions";
import { remoteAgentBinding, type RemoteAgentBinding } from "../Agent/Connection/RemoteAgentBinding";
import { RemoteAgentDirectory } from "../Agent/Connection/RemoteAgentDirectory";
import { RemoteRuns, remoteNoReply, remoteNotReached, type RemotePrompt } from "./Conversation+RemoteAgent";

const prefix = "temporary:";

type Summary = Omit<Conversation, "messages">;
type Entry = { id: number; kind: string; data?: unknown; model?: JSONObject[] };
type Loaded = { reference: ConversationReference; presentation?: { title?: string; visible?: boolean }; favorite: boolean; unread: boolean;
  agent?: { model?: { provider: string; modelId: string }; thinkingLevel?: Thinking }; metadata: JSONObject; entries: Entry[] };
type Listed = Omit<Loaded, "entries"> & { lastMessageAt?: number };
export type RunResult = { receipt: { status: string; reason?: string; entry?: number; answer?: number }; messages: JSONObject[]; failure?: string };
type SendInput = { id?: string; text: string; temporary: boolean; model?: NonNullable<Conversation["model"]>; agent?: AgentSelection; thinking?: Thinking; services: string[]; attachments: Attachment[]; skill?: string };
export type InvokedSkill = SkillInvocation & { instructions: string; services: string[] };
export type ResolveAttachments = (session: Session, id: number, temporary: boolean, attachments: Attachment[]) => Promise<{ files: Attachment[]; content: JSONObject[] }>;
type OpenPage = { id?: string; url: URL; temporary: boolean; model?: NonNullable<Conversation["model"]>; thinking?: Thinking; services: string[] };
type ScheduledSend = { id: string; name: string; bind: (key: string) => Promise<void>; started: (run: Promise<RunResult>) => void };
type TrackAdmission = { check: () => void; submitted: (run: Promise<RunResult>) => void };
type Execution = { key: string; session: Session; reference: ConversationReference; temporary: boolean };
export type ConversationTools = {
  readonly schema: Tool;
  functionNames(temporary: boolean): string[];
  skills(): Promise<{ skills: { name: string; description: string }[]; conflicts: string[] }>;
  skill(name: string): Promise<InvokedSkill>;
  services(): Promise<Service[]>;
  executor(execution: Execution & { traced: (callID: string, trace: () => RecordedTrace) => void }): (call: ToolCall, signal: AbortSignal) => Promise<ToolOutcome>;
  runInBackground(execution: Execution, job: BackgroundRun, signal: AbortSignal): Promise<BackgroundOutcome>;
  browsing<T>(key: string, host: string, operation: () => Promise<T>): Promise<T>;
  retire(key: string): void;
  closeConversation(key: string): void;
  servicesChanged(key: string, services: readonly string[]): void;
  ask(key: string, prompt: RemotePrompt, signal: AbortSignal): Promise<string>;
};
type Traces = Map<string, () => RecordedTrace>;
type Stream =
  | { kind: "idle" }
  | { kind: "streaming"; partial: AssistantMessage };

function textOf(blocks: JSONObject[]) {
  return blocks.filter(block => block.type === "text" && typeof block.text === "string" && block.oxAttachment === undefined).map(block => block.text as string).join("\n");
}

function purposeOf(block: JSONObject) {
  const purpose = (block.arguments as JSONObject | undefined)?.purpose;
  return typeof purpose === "string" && purpose.trim() ? purpose : String(block.name);
}

export function presentMessage(message: ModelMessage | JSONObject, id: string, parentEntry?: number, files?: ReadonlyMap<string, FileRecord | null>,
  purposes?: ReadonlyMap<string, string>, live?: Traces): Message | undefined {
  const value = message as JSONObject;
  if (value.role === "system") return;
  const blocks = (typeof value.content === "string" ? [{ type: "text", text: value.content }] : Array.isArray(value.content) ? value.content : []) as JSONObject[];
  const text = textOf(blocks);
  const time = Number(value.timestamp) || 0;
  const attachments = blocks.flatMap(block => {
    if (typeof block.oxAttachment !== "string") return [];
    const record = files?.get(block.oxAttachment);
    if (record === null) return [{ id: block.oxAttachment, name: "Deleted file", mime: "application/octet-stream", size: 0, deleted: true as const }];
    if (!record) return [];
    const name = record.path.split("/").at(-1) ?? record.path;
    return [{ id: record.path, name, mime: mime(name), size: record.size }];
  });
  const traced = (trace?: RecordedTrace) => trace?.steps.length ? { steps: trace.steps.map(stepSummary), ...trace.omitted ? { omittedSteps: trace.omitted } : {} } : {};
  if (value.role === "toolResult") {
    return { ...traced(storedTrace(value.details)), id, parentEntry, role: "tool", text, action: purposes?.get(String(value.toolCallId)) ?? String(value.toolName ?? ""), failed: value.isError === true || undefined, time,
      attachments: attachments.length ? attachments : undefined };
  }
  const thinking = blocks.flatMap(block => block.type === "thinking" && typeof block.thinking === "string" ? [block.thinking] : []).join("\n");
  const action = blocks.flatMap(block => block.type === "toolCall" && typeof block.name === "string" ? [purposeOf(block)] : []).join(", ");
  const running = blocks.flatMap(block => block.type === "toolCall" ? live?.get(String(block.id))?.() ?? [] : []);
  return { ...traced({ steps: running.flatMap(trace => trace.steps), omitted: running.reduce((total, trace) => total + trace.omitted, 0) }), id, parentEntry, role: value.role === "user" ? "user" : "assistant", text, time, thinking: thinking || undefined, action: action || undefined,
    attachments: attachments.length ? attachments : undefined };
}

function project(entries: readonly Entry[], stream: Stream, files: ReadonlyMap<string, FileRecord | null>, live?: Traces, reviewing?: string): Message[] {
  const messages: Message[] = [];
  const finished = new Set(live ? entries.flatMap(entry => (entry.model ?? []).map(message => message.toolCallId)) : []);
  const unfinished = live && new Map([...live].filter(([id]) => !finished.has(id)));
  const purposes = new Map<string, string>();
  let followUp: { job: string; start: number } | undefined;
  const append = (message: Message) => messages.push(followUp && messages.length === followUp.start ? { ...message, background: followUp.job } : message);
  const settle = () => {
    if (followUp && !messages.slice(followUp.start).some(message => message.text.trim() || message.action || message.attachments?.length || message.shoveler)) messages.length = followUp.start;
    followUp = undefined;
  };
  for (const entry of entries) {
    if (entry.kind === followUpEntryKind) {
      settle();
      followUp = { job: String((entry.data as JSONObject | undefined)?.jobId), start: messages.length };
      continue;
    }
    if (entry.kind === "pi.compaction") {
      const before = messages.at(-1);
      if (before) messages[messages.length - 1] = { ...before, compacted: true };
    }
    if (["pi.reset", "pi.compaction"].includes(entry.kind)) continue;
    for (const [index, raw] of (entry.model ?? []).entries()) {
      for (const block of Array.isArray(raw.content) ? raw.content as JSONObject[] : []) {
        if (block.type === "toolCall" && typeof block.id === "string") purposes.set(block.id, purposeOf(block));
      }
      const message = presentMessage(raw, entry.id + ":" + index, entry.id, files, purposes, unfinished);
      if (message?.role === "user") settle();
      if (message && (message.text || message.thinking || message.action || message.attachments?.length)) append(message);
    }
    const shovelers = (entry.data as JSONObject | undefined)?.shovelers;
    if (Array.isArray(shovelers)) for (const [index, shoveler] of shovelers.entries())
      append({ id: entry.id + ":shoveler:" + index, parentEntry: entry.id, role: "assistant", text: "", time: messages.at(-1)?.time ?? 0, shoveler: shoveler as unknown as Shoveler });
  }
  if (stream.kind === "streaming") {
    const message = presentMessage(stream.partial, "stream", undefined, undefined, undefined, unfinished);
    if (message && (message.text || message.thinking || message.action)) append(message);
  }
  if (!followUp || followUp.job !== reviewing) settle();
  return messages;
}

function userFacingError(raw: string) {
  if (/\b429\b|rate.?limit|quota|too many requests/i.test(raw)) return "Rate limit reached — the model provider's quota is exhausted. Try again later or switch model.";
  if (/fetch failed|network error|socket hang up|\bE(?:CONN\w+|NOTFOUND|TIMEDOUT|AI_AGAIN)\b/i.test(raw)) return "Network error — check your connection and try again.";
  const trimmed = raw.trim();
  return trimmed.length > 240 ? trimmed.slice(0, 240) + "…" : trimmed || "The model did not finish the response.";
}

function storedEnding(value: unknown): TurnEnding | undefined {
  const ending = value as { kind?: unknown; message?: unknown; reason?: unknown } | null | undefined;
  if (ending?.kind === "stopped") return { kind: "stopped" };
  if (ending?.kind === "failed" && typeof ending.message === "string") return { kind: "failed", message: ending.message, reason: ending.reason === "length" ? "length" : "error" };
}

type RecordedSkill = SkillInvocation & { argument: string; digest: string };
type ProgressNote = { text: string; at: number };
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
const skillsOf = (metadata: JSONObject) => Array.isArray(metadata.skillInvocations) ? metadata.skillInvocations as RecordedSkill[] : [];
const progressOf = (metadata: JSONObject) => Array.isArray(metadata.progress) ? metadata.progress as ProgressNote[] : [];

function presentSkills(messages: Message[], skills: readonly RecordedSkill[]) {
  if (!skills.length) return messages;
  const known = new Map(skills.map(skill => [skill.digest, skill]));
  return messages.map(message => {
    const found = message.role === "user" ? known.get(digestOf(message.text)) : undefined;
    return found ? { ...message, text: found.argument, skill: { name: found.name, description: found.description, source: found.source } } : message;
  });
}

function placeProgress(messages: Message[], notes: readonly ProgressNote[]) {
  notes.forEach(({ text, at }, number) => {
    let index = messages.findLastIndex(message => message.id !== "stream" && message.time <= at);
    if (index < 0) return;
    while (messages[index + 1]?.role === "tool") index++;
    messages.splice(index + 1, 0, { id: "progress-" + number, role: "assistant", text, time: at, progress: true });
  });
  return messages;
}

const skillTitle = (skill: SkillInvocation, argument: string) => argument || (skill.source === "system" ? "Ox" : "/" + skill.name);

type Download = { path: string; size: number; at: number };
const downloadsOf = (metadata: JSONObject) => Array.isArray(metadata.downloads) ? metadata.downloads as Download[] : [];

function placeDownloads(messages: Message[], downloads: readonly Download[]) {
  for (const { path, size, at } of downloads) {
    const started = messages.findLastIndex(message => (message.role === "tool" || message.action) && message.time <= at);
    const index = messages[started]?.role === "assistant" ? started + 1 : started;
    const message = messages[index];
    if (message?.role !== "tool") continue;
    const name = path.split("/").at(-1)!;
    messages[index] = { ...message, attachments: [...message.attachments ?? [], { id: path, name, size,
      mime: mime(name) }] };
  }
  return messages;
}

function attachmentIDs(entries: readonly Entry[]) {
  return [...new Set(entries.flatMap(entry => (entry.model ?? []).flatMap(message => Array.isArray(message.content)
    ? (message.content as JSONObject[]).flatMap(block => typeof block.oxAttachment === "string" ? [block.oxAttachment] : []) : [])))];
}

function applyDeltas(partial: AssistantMessage, changes: unknown) {
  const content = [...partial.content] as unknown as JSONObject[];
  for (const change of Array.isArray(changes) ? changes as JSONObject[] : []) {
    const index = change.contentIndex, delta = change.delta;
    if (typeof index !== "number" || typeof delta !== "string") continue;
    const field = change.type === "thinking_delta" ? "thinking" : "text";
    const block = content[index] ?? { type: field };
    content[index] = { ...block, [field]: String(block[field] ?? "") + delta };
  }
  return { ...partial, content } as unknown as AssistantMessage;
}

export class Conversations {
  normal!: Session;
  private temporarySession?: Promise<Session>;
  readonly active = new Set<string>();
  private readonly pendingModels = new Map<string, { model: NonNullable<Conversation["model"]>; thinking: Thinking; manual: boolean }>();
  files!: ProfileFiles;
  agents!: RemoteAgentDirectory;
  readonly remote = new RemoteRuns(this.remoteHost());
  children!: ChildConversations;
  private views = new Map<string, Conversation>();
  private renamed = new Map<string, string>();
  private titles = new Map<string, Summary>();
  private streams = new Map<string, Stream>();
  private traces = new Map<string, Traces>();
  private tracePublishes = new Map<string, ReturnType<typeof setTimeout>>();
  private batching = new Map<string, ReturnType<typeof setTimeout>>();
  private admissions = new Map<string, Promise<unknown>>();
  private observed = new Map<string, Promise<RunResult>>();
  private pages = new Map<string, AbortController>();
  private submissions = new Map<string, ConversationSubmissionQueue>();
  private follows = new Map<string, FollowIntent[]>();
  private wireKeys = new Map<string, string>();
  private wireIDs = new Map<string, string>();
  private backgrounds = new Map<string, BackgroundExecutions>();
  private reviewing = new Map<string, { job: string; unread: boolean; previousMessage?: string }>();
  private closed = false;
  private importedFiles = new Map<string, Set<string>>();
  private downloading: Promise<unknown> = Promise.resolve();
  private saving: Promise<unknown> = Promise.resolve();

  constructor(readonly profile: Profile, private providers: Providers, private tools: ConversationTools,
    private trash: (path: string) => Promise<void>, private emit: (value: Conversation, completed?: boolean) => void,
    private report: (error: unknown) => void, private locale: () => string, private removed: (key: string) => void) {}

  async open() {
    this.normal = await DurableProfileStore.open(this.profile.folder, this.profile.id, this.trash);
    this.files = new ProfileFiles(this.normal.runtime);
    this.agents = new RemoteAgentDirectory(join(this.profile.folder, ".ox", "remote-agents.json"));
    return this;
  }

  async warm() {
    const started = Date.now();
    await this.normal.runtime.command({ action: "composePrompt", promptState: await this.promptState(false) });
    Log.perf.info(`Conversations.warm ms=${Date.now() - started}`);
  }

  async busy() {
    if (this.active.size || this.admissions.size) return true;
    const plan = await this.normal.runtime.command<{ tasks: unknown[]; submissions: unknown[] }>({ action: "recoveryPlan" });
    return plan.submissions.length > 0 || plan.tasks.length > 0;
  }

  private key(id: number, temporary: boolean) { return temporary ? prefix + id : String(id); }

  private async temporary() {
    this.temporarySession ??= DurableProfileStore.temporary().catch(error => { this.temporarySession = undefined; throw error; });
    return this.temporarySession;
  }

  async session(key: string) {
    const temporary = key.startsWith(prefix);
    const label = temporary ? key.slice(prefix.length) : key;
    const id = Number(label);
    if (!/^(0|[1-9]\d*)$/.test(label) || !Number.isSafeInteger(id)) throw new Error("Invalid conversation ID");
    const session = temporary ? await this.temporary() : this.normal;
    const reference: ConversationReference = { profileID: session.profileID, conversationID: id };
    return { session, id, reference, temporary, key };
  }

  wireID(key: string) {
    if (!key.startsWith(prefix)) return compatibilityConversationID(this.profile.id, Number(key));
    const known = this.wireIDs.get(key);
    if (known) return known;
    const id = randomUUID();
    this.wireIDs.set(key, id);
    this.wireKeys.set(id, key);
    return id;
  }

  keyForWireID(id: string) {
    const known = this.wireKeys.get(id.toLowerCase());
    if (known) return known;
    const durable = parseCompatibilityConversationID(this.profile.id, id);
    if (durable !== undefined) return this.key(durable, false);
  }

  async visible(key: string) {
    const { session, reference } = await this.session(key);
    const found = await session.runtime.command<{ item: unknown }>({ action: "applicationSummary", reference }).catch(() => ({ item: null }));
    return !!found.item;
  }

  async load(key: string, history?: { limit: number }) {
    const { session, reference } = await this.session(key);
    return session.runtime.command<Loaded>({ action: "applicationLoad", reference, ...history ? { history } : {} });
  }

  private summary(state: Omit<Loaded, "entries">, temporary: boolean, fields: JSONObject = state.metadata): Summary {
    const model = this.modelOf(state, fields);
    const id = this.key(state.reference.conversationID, temporary);
    const executions = this.backgrounds.get(id)?.activeJobs;
    return { id, ...executions?.length ? { executions } : {}, title: state.presentation?.title || "New conversation", updated: Number(fields.updated) || 0,
      favorite: state.favorite, unread: state.unread, temporary, parent: typeof fields.parent === "string" ? fields.parent : undefined,
      model: model ? modelChoice(model) : undefined, thinking: state.agent?.thinkingLevel ?? (state.agent?.model ? "off" : undefined), running: this.active.has(id),
      ending: this.active.has(id) ? undefined : storedEnding(fields.ending),
      services: Array.isArray(fields.services) ? fields.services.filter((service): service is string => typeof service === "string") : [],
      ...this.agentView(remoteAgentBinding(fields)) };
  }

  private agentView(binding: RemoteAgentBinding | undefined): { agent: ConversationAgent } | {} {
    if (!binding) return {};
    const directory = this.agents;
    const status = directory.statuses.get(binding.endpoint);
    const model = directory.model(binding.model, binding.endpoint);
    return { agent: { endpoint: binding.endpoint, name: directory.displayName(binding.endpoint), status: status?.kind ?? "checking",
      link: status?.kind === "online" ? "open" : status?.kind === "offline" ? "idle" : "connecting", machine: directory.machine(binding.endpoint),
      model: binding.model ?? directory.defaultModels.get(binding.endpoint), modelName: directory.modelName(binding.model, binding.endpoint),
      models: (directory.models.get(binding.endpoint) ?? []).map(item => ({ ...item.reference, name: item.name, reasoning: item.reasoning, thinkingLevels: item.thinkingLevels })),
      thinking: binding.thinkingLevel ?? directory.defaultThinkingLevels.get(binding.endpoint), thinkingLevels: model?.thinkingLevels ?? ["off"],
      folder: binding.folder, cwd: binding.cwd ?? directory.cwd(binding.endpoint),
      repositories: (binding.repositories ?? []).map(({ root, name, remote, summary }) => ({ root, name, remote, summary })) } };
  }

  agentList(): AgentList {
    return { agents: this.agentChoices(), ...this.agents.defaultEndpoint ? { defaultEndpoint: this.agents.defaultEndpoint } : {} };
  }

  agentChoices(): AgentChoice[] {
    const directory = this.agents;
    return directory.agents.map(agent => {
      const status = directory.statuses.get(agent.endpoint);
      const model = directory.newConversationModel(agent.endpoint);
      return { name: agent.name, endpoint: agent.endpoint, status: status?.kind ?? "checking", isDefault: directory.defaultEndpoint === agent.endpoint,
        models: (directory.models.get(agent.endpoint) ?? []).map(item => ({ ...item.reference, name: item.name, reasoning: item.reasoning, thinkingLevels: item.thinkingLevels })),
        ...model ? { defaultModel: model } : {}, ...directory.defaultThinkingLevels.get(agent.endpoint) ? { defaultThinking: directory.defaultThinkingLevels.get(agent.endpoint) } : {},
        ...status?.kind === "online" ? { implementation: status.implementation, version: status.version, machine: status.machine, cwd: status.cwd } : {},
        ...status?.kind === "offline" ? { error: status.error } : {} };
    });
  }

  private remoteHost() {
    const conversations = this;
    return {
      get directory() { return conversations.agents; },
      prepare: (key: string) => this.prepareRemote(key),
      record: async (key: string, entries: JSONObject[]) => {
        const { session, reference } = await this.session(key);
        await session.runtime.command({ action: "conversationRecord", reference, entries });
        await this.save(key, { metadata: { updated: Date.now() } });
        this.schedule(key, false);
      },
      execute: async (key: string, call: ToolCall, signal: AbortSignal) => {
        const execution = await this.session(key);
        return this.tools.executor({ ...execution, traced: (callID, trace) => this.trace(key, callID, trace) })(call, signal);
      },
      ask: (key: string, prompt: RemotePrompt, signal: AbortSignal) => this.tools.ask(key, prompt, signal),
      readBinding: async (key: string) => remoteAgentBinding((await this.load(key, { limit: 1 })).metadata),
      updateBinding: async (key: string, change: (binding: RemoteAgentBinding) => RemoteAgentBinding) => {
        await this.save(key, { metadata: current => {
          const binding = remoteAgentBinding(current);
          return binding ? { remoteAgent: change(binding) } : {};
        } });
        if (this.titles.has(key)) this.schedule(key, false);
      },
      streamed: (key: string, partial: JSONObject | undefined) => {
        this.streams.set(key, partial ? { kind: "streaming", partial: partial as unknown as AssistantMessage } : { kind: "idle" });
        if (partial) this.schedule(key, true);
      },
    };
  }

  private async prepareRemote(key: string) {
    const { session, reference, temporary } = await this.session(key);
    const promptState = await this.promptState(temporary);
    const config = { model: "agent", contextWindow: 1_000_000, maxTokens: 32768, reasoning: false, promptState, isolatedFiles: temporary, systemUpdates: true,
      toolExecutionMode: "parallel", tools: [{ ...this.tools.schema, executionMode: "parallel" }] };
    await session.runtime.command({ action: "attach", config, reference });
    const stored = await this.load(key, { limit: 1 });
    const ids = Array.isArray(stored.metadata.services) ? stored.metadata.services as string[] : [];
    const services = (await this.tools.services()).filter(service => ids.includes(service.id));
    const turnState = await this.turnState(key, temporary, [], services);
    const composed = await session.runtime.command<{ sections: Record<string, string> }>({ action: "composeContext", reference, promptState, turnState });
    const { name, description, parameters } = this.tools.schema;
    return { context: { sections: Object.fromEntries(Object.entries(composed.sections).map(([name, text]) => ["ox_" + name, text])) } as JSONObject,
      tools: [{ name, description, parameters }] as unknown as JSONObject[], toolName: name };
  }

  async list(include?: (summary: Summary, metadata: JSONObject, lastMessageAt: number | undefined) => void) {
    const items: Summary[] = [];
    let cursor: unknown;
    do {
      const page = await this.normal.runtime.command<{ items: Listed[]; next?: unknown }>({ action: "applicationList", limit: 100, ...cursor ? { listCursor: cursor } : {} });
      for (const item of page.items) {
        const summary = this.summary(item, false);
        items.push(summary);
        this.titles.set(summary.id, summary);
        include?.(summary, item.metadata, item.lastMessageAt);
      }
      cursor = page.next;
    } while (cursor);
    return items.sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.updated - a.updated);
  }

  async search(query: string) {
    const needle = query.toLocaleLowerCase().trim();
    const all = await this.list();
    if (!needle) return all;
    const matches: Summary[] = [];
    for (const item of all) {
      if (item.title.toLocaleLowerCase().includes(needle) || (await this.get(item.id)).messages.some(message => message.text.toLocaleLowerCase().includes(needle))) matches.push(item);
    }
    return matches;
  }

  private trace(key: string, callID: string, trace: () => RecordedTrace) {
    this.traces.set(key, (this.traces.get(key) ?? new Map()).set(callID, trace));
    this.tracePublishes.set(key, this.tracePublishes.get(key) ?? setTimeout(() => {
      this.tracePublishes.delete(key);
      void this.publish(key).catch(error => Log.session.warning(`ConversationManager.trace unpublished conversation=${key} error=${errorText(error)}`));
    }, 120));
  }

  async renameFileReferences(from: string, to: string) {
    for (const [reference, current] of this.renamed) if (current === from) this.renamed.set(reference, to);
    this.renamed.set(from, to);
    await this.filesChanged();
  }

  async filesChanged() {
    for (const key of this.views.keys()) await this.publish(key);
  }

  async stepDetail(key: string, step: string): Promise<StepDetail | null> {
    const live = [...this.traces.get(key)?.values() ?? []].map(trace => trace());
    const find = (traces: readonly RecordedTrace[]) => traces.flatMap(trace => trace.steps).find(({ id }) => id === step);
    const found = find(live) ?? find((await this.load(key)).entries.flatMap(entry => (entry.model ?? []).flatMap(message => storedTrace(message.details) ?? [])));
    if (!found) return null;
    const { id: _id, sources: _sources, ...detail } = found;
    return detail;
  }

  async get(key: string, streamOnly = false): Promise<Conversation> {
    const stream = this.streams.get(key) ?? { kind: "idle" };
    const last = this.views.get(key);
    if (streamOnly && last) {
      const stored = last.messages.filter(message => message.id !== "stream");
      const { reviewing } = last;
      const streamed = project([], stream, new Map());
      const started = !reviewing || stored.some(message => message.background === reviewing);
      return { ...last, running: true, messages: [...stored, ...started ? streamed : streamed.map(message => ({ ...message, background: reviewing }))] };
    }
    const { session, temporary } = await this.session(key);
    const stored = await this.load(key);
    const summary = this.summary(stored, temporary);
    const references = attachmentIDs(stored.entries);
    const records = await new ProfileFiles(session.runtime).resolve(references.map(reference => this.renamed.get(reference) ?? reference));
    const files = new Map(references.map((reference, index) => [reference, records[index] ?? null]));
    const saved = downloadsOf(stored.metadata);
    const present = saved.length ? new Set((await new ProfileFiles(session.runtime).list(`conversations/${stored.reference.conversationID}/`)).map(file => file.path)) : undefined;
    const downloads = saved.filter(file => present?.has(file.path));
    const queued = this.submissions.get(key)?.queuedMessages;
    const reviewing = this.reviewing.get(key)?.job;
    const follow = this.follows.get(key);
    const value: Conversation = { ...summary, running: this.active.has(key), messages: placeProgress(placeDownloads(presentSkills(project(stored.entries, stream, files, this.traces.get(key), reviewing), skillsOf(stored.metadata)), downloads), progressOf(stored.metadata)),
      fill: this.fill(stored), ...queued?.length ? { queued } : {}, ...reviewing ? { reviewing } : {}, ...follow?.length ? { follow } : {} };
    this.views.set(key, value);
    this.titles.set(key, summary);
    return value;
  }

  async publish(key: string, completed = false, streamOnly = false) {
    if (this.closed || !this.titles.has(key)) return;
    const value = await this.get(key, streamOnly);
    this.views.set(key, value);
    this.emit(value, completed);
  }

  private schedule(key: string, streamOnly: boolean) {
    const pending = this.batching.get(key);
    if (pending && streamOnly) return;
    if (pending) clearTimeout(pending);
    this.batching.set(key, setTimeout(() => {
      this.batching.delete(key);
      void this.publish(key, false, streamOnly).catch(this.report);
    }, 30));
  }

  private receive(key: string, events: JSONObject[]) {
    if (this.closed) return;
    let structural = false;
    for (const event of events) {
      const stream = this.streams.get(key) ?? { kind: "idle" };
      switch (event.type) {
        case "message_start": {
          const message = event.message as AssistantMessage | undefined;
          if (message?.role === "assistant") this.streams.set(key, { kind: "streaming", partial: message });
          else structural = true;
          break;
        }
        case "message_update":
          if (event.partial) this.streams.set(key, { kind: "streaming", partial: event.partial as AssistantMessage });
          else if (stream.kind === "streaming") this.streams.set(key, { kind: "streaming", partial: applyDeltas(stream.partial, event.changes) });
          break;
        case "message_end":
        case "turn_end":
          this.streams.set(key, { kind: "idle" });
          structural = true;
          break;
        default:
          structural = true;
      }
    }
    this.schedule(key, !structural);
  }

  async create(temporary: boolean, title: string, services: string[], parent?: string, entries?: JSONObject[], parentConversationID?: string) {
    const session = temporary ? await this.temporary() : this.normal;
    const now = Date.now();
    const created = await session.runtime.command<{ reference: unknown }>({ action: "conversationCreate", title: title.slice(0, 140) || "New conversation",
      metadata: { updated: now, createdAtMs: now, services, ...parent ? { parent } : {}, ...parentConversationID ? { parentConversationID } : {} },
      ...entries ? { entries } : {} });
    const reference = DurableProfileStore.reference(created.reference, session.profileID);
    const key = this.key(reference.conversationID, temporary);
    Log.session.info(`ConversationManager.create conversation=${key} temporary=${temporary}`);
    return this.get(key);
  }

  private save(key: string, change: { title?: string; favorite?: boolean; metadata?: JSONObject | ((current: JSONObject) => JSONObject) }) {
    const save = this.saving.then(async () => {
      const { session, reference } = await this.session(key);
      const current = change.metadata && (await this.load(key, { limit: 1 })).metadata;
      const metadata = current && { ...current, ...typeof change.metadata === "function" ? change.metadata(current) : change.metadata };
      delete metadata?.nativeProviderID;
      delete metadata?.nativeReasoningEffort;
      await session.runtime.command({ action: "applicationSave", reference, ...change.title !== undefined ? { title: change.title } : {},
        ...change.favorite !== undefined ? { favorite: change.favorite } : {}, ...metadata ? { metadata } : {} });
    });
    this.saving = save.catch(() => {});
    return save;
  }

  private modelOf(state: Pick<Loaded, "agent" | "metadata">, fields: JSONObject = state.metadata) {
    const ref = state.agent?.model;
    const provider = ref?.provider.startsWith("ox-native:") && typeof fields.nativeProviderID === "string" ? fields.nativeProviderID : ref?.provider;
    return ref && provider ? this.providers.models.getModel(provider, ref.modelId) : undefined;
  }

  private fill(stored: Loaded) { return contextFill(stored.entries, this.modelOf(stored)?.contextWindow); }

  async usage(key: string) {
    const { session, reference } = await this.session(key);
    const [stored, layout] = await Promise.all([this.load(key), session.runtime.command<ContextLayout>({ action: "conversationContext", reference, layout: true })
      .catch(error => { Log.session.warning(`Conversations.usage layout unavailable error=${errorText(error)}`); return { categories: [] }; })]);
    const names = new Map(this.providers.models.getModels().map(model => [model.id, model.name]));
    return conversationUsage(stored.entries, this.fill(stored), layout, message => names.get(message.model) ?? message.model);
  }

  async saveDownload(key: string, suggested: string, data: Uint8Array) {
    const { session, id, temporary } = await this.session(key);
    if (temporary) throw new Error("Temporary conversations can't save downloads.");
    const save = this.downloading.then(async () => {
      const folder = `conversations/${id}/`;
      const files = new ProfileFiles(session.runtime);
      const name = await importName(suggested, async candidate => !await files.record(folder + candidate));
      const at = Date.now();
      await session.runtime.writeFile(data, folder + name);
      await this.save(key, { metadata: current => ({ downloads: [...downloadsOf(current), { path: folder + name, size: data.byteLength, at }] }) });
      return name;
    });
    this.downloading = save.catch(() => {});
    const name = await save;
    await this.publish(key);
    return name;
  }

  async importRemoteMCPFiles(key: string, files: RemoteMCPFile[]) {
    const known = this.importedFiles.get(key) ?? new Set<string>();
    this.importedFiles.set(key, known);
    const fresh = files.filter(({ data }) => {
      const digest = bytesHash(data);
      return !known.has(digest) && known.add(digest);
    });
    for (const { name, data } of fresh) {
      try { await this.saveDownload(key, name, data); }
      catch (error) { known.delete(bytesHash(data)); throw error; }
    }
    Log.session.info(`Conversation.importRemoteMCPFiles count=${fresh.length} received=${files.length} bytes=${files.reduce((sum, file) => sum + file.data.byteLength, 0)}`);
  }

  async createChild(parent: string, title: string, services: string[]) {
    const owner = await this.session(parent);
    if (owner.temporary) throw new Error("Delegation requires a saved parent and a new conversation.");
    const child = await this.create(false, title, services, undefined, undefined, this.wireID(parent));
    await this.save(parent, { metadata: current => ({ childConversationIDs: [...Array.isArray(current.childConversationIDs)
      ? current.childConversationIDs.filter(id => typeof id === "string") : [], this.wireID(child.id)] }) });
    Log.session.info(`ConversationManager.child parent=${parent} child=${child.id}`);
    return child;
  }

  async childrenOf(parent: string, only?: string) {
    const owner = await this.session(parent);
    if (this.closed || owner.temporary || !await this.visible(parent)) throw new Error("The parent conversation is unavailable.");
    const { metadata } = await this.load(parent, { limit: 1 });
    const ids = Array.isArray(metadata.childConversationIDs) ? metadata.childConversationIDs : [];
    const children = new Map<string, { key: string; id: string }>();
    const distinct = new Set(ids.filter((id): id is string => typeof id === "string").map(id => id.toLowerCase()));
    for (const id of only && distinct.has(only) ? [only] : distinct) {
      const key = this.keyForWireID(id);
      if (!key || key === parent || key.startsWith(prefix) || children.has(key) || !await this.visible(key)) continue;
      const { metadata: record } = await this.load(key, { limit: 1 });
      if (typeof record.parentConversationID === "string" && this.keyForWireID(record.parentConversationID) === parent) children.set(key, { key, id: this.wireID(key) });
    }
    return [...children.values()];
  }

  private async promptState(temporary: boolean) {
    const memory = await this.files.text("MEMORY.md");
    const scope = { deviceID: "windows", profileID: this.profile.id };
    const deviceContext = { active: scope, devices: [{ ...scope, functions: this.tools.functionNames(temporary), serviceKinds: ["web", "api", "mcp"],
      presentation: "conversation-bubbles", externalFiles: !temporary }] };
    return { memory, deviceContext };
  }

  async inspection(key: string) {
    const { session, reference, temporary } = await this.session(key);
    const [rendered, context] = await Promise.all([
      session.runtime.command<{ rendered: string }>({ action: "composePrompt", promptState: await this.promptState(temporary) }),
      session.runtime.command<{ messages: ModelMessage[] }>({ action: "conversationContext", reference }),
    ]);
    return { systemPrompt: rendered.rendered, tools: [this.tools.schema], messages: context.messages };
  }

  private async turnState(key: string, temporary: boolean, filePaths: string[], services: Service[], model?: NonNullable<Conversation["model"]>, thinking: Thinking = "off"): Promise<TurnState> {
    const [prompt, children, skills, modelContext] = await Promise.all([this.promptState(temporary), temporary ? undefined : this.children.list(key),
      this.tools.skills(), (model ? this.modelContext(model, thinking) : Promise.resolve(undefined)).catch(error => { Log.agent.warning(`Conversations.modelContext failed error=${errorText(error)}`); return undefined; })]);
    return { skills: skills.skills, skillConflicts: skills.conflicts, services: services.map(service => ({ domain: service.id, description: service.description })),
      deviceContext: prompt.deviceContext as TurnState["deviceContext"], filePaths, storageMode: temporary ? "temporary" : "persisted", responseLanguage: this.responseLanguage(),
      ...children ? { children } : {}, ...modelContext ? { modelContext } : {} };
  }

  private responseLanguage() {
    const locale = new Intl.Locale(this.locale());
    if (locale.language === "en") return null;
    return { identifier: locale.toString(), name: new Intl.DisplayNames(["en"], { type: "language" }).of(locale.toString()) ?? locale.toString() };
  }

  private async modelContext(choice: NonNullable<Conversation["model"]>, thinking: Thinking) {
    const providers = await this.providers.list();
    const current = providers.find(provider => provider.id === choice.provider);
    const model = current?.models.find(item => item.id === choice.id);
    const connected = providers.filter(provider => provider.configured && provider.models.length);
    const list = (models: { id: string; name: string; reasoning?: boolean; thinkingLevels?: Thinking[] }[]) => {
      const shown = models.slice(0, 40).map(item => {
        const levels = item.reasoning && item.thinkingLevels?.length ? `; thinking ${item.thinkingLevels.join("/")}` : "";
        return item.name && item.name !== item.id ? `${item.name} (${item.id}${levels})` : item.id + (levels ? ` (${levels.slice(2)})` : "");
      });
      return shown.join(", ") + (models.length > shown.length ? `, and ${models.length - shown.length} more (use ox.provider.models)` : "");
    };
    const now = new Date();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const today = now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: zone });
    return [
      `Today is ${today}; the user's time zone is ${zone}.`,
      `This conversation runs on ${model?.name ?? choice.id} (model ID ${choice.id}) from ${current?.name ?? choice.provider} (provider ID ${choice.provider}), thinking ${model?.reasoning ? thinking : "off"}.`,
      this.defaultContext(providers),
      connected.length ? "Connected model providers and the models they offer:" : "No model provider is connected yet.",
      ...connected.map(provider => `- ${provider.name} (${provider.id}): ${list(provider.models)}`),
      "When the user names a model, match it against these lists first; names are often shortened or reordered, such as a version and family name without the vendor prefix. Check ox.provider.models for a connected provider before searching the web, and ask the user only when no connected provider plausibly offers it.",
    ].join("\n");
  }

  private defaultContext(providers: Awaited<ReturnType<Providers["list"]>>) {
    const choice = this.children?.defaultModel();
    const provider = choice && providers.find(item => item.id === choice.provider);
    const name = choice ? `${provider?.models.find(item => item.id === choice.id)?.name ?? choice.id} from ${provider?.name ?? choice.provider}` : "no model yet";
    return `New conversations start on ${name}. Neither you nor any function can change that default; the user changes it by picking a model in the model menu of a new conversation before sending its first message.`;
  }

  private async configure(key: string, choice: NonNullable<Conversation["model"]>, thinking: Thinking) {
    const execution = await this.session(key);
    const { session, reference, temporary } = execution;
    const model = this.providers.require(choice);
    const thinkingLevel = model.reasoning && thinking !== "off" ? thinking : null;
    const execute = this.tools.executor({ ...execution, traced: (callID, trace) => this.trace(key, callID, trace) });
    session.host.bind(reference.conversationID, session.runtime, session.profileID, {
      model, providerID: model.provider, tools: [this.tools.schema],
      stream: (context, options) => this.providers.models.streamSimple(model, context,
        { ...options, sessionId: this.wireID(key), ...thinkingLevel ? { reasoning: thinkingLevel as SimpleStreamOptions["reasoning"] } : {} }),
      execute,
      events: events => this.receive(key, events),
      ...temporary ? {} : { background: {
        run: (job: BackgroundRun, signal: AbortSignal) => this.tools.runInBackground(execution, job, signal),
        changed: () => void this.background(key).refresh(),
      } },
    });
    const config = { model: model.id, providerID: model.provider, promptState: await this.promptState(temporary), isolatedFiles: temporary,
      contextWindow: model.contextWindow, maxTokens: model.maxTokens, reasoning: model.reasoning, thinkingLevel, systemUpdates: true,
      toolExecutionMode: "parallel", tools: [{ ...this.tools.schema, executionMode: "parallel" }] };
    const attached = await session.runtime.command<{ reference: unknown }>({ action: "attach", config, reference });
    const returned = DurableProfileStore.reference(attached.reference, session.profileID);
    if (returned.conversationID !== reference.conversationID) throw new Error("Native attachment returned another conversation identity");
  }

  private duringAdmission<T>(key: string, action: () => Promise<T>) {
    const previous = this.admissions.get(key);
    const task = (previous ?? Promise.resolve()).catch(() => {}).then(action);
    this.admissions.set(key, task);
    return task.finally(() => { if (this.admissions.get(key) === task) this.admissions.delete(key); });
  }

  changeService(key: string, service: string, attached: boolean, check: () => void) {
    return this.duringAdmission(key, async () => {
      if (!await this.visible(key)) throw new Error("This conversation is closed.");
      const current = await this.get(key);
      check();
      if (current.services.includes(service) === attached) return current;
      const selected = attached ? [...current.services, service] : current.services.filter(value => value !== service);
      return this.change(key, { services: selected });
    });
  }

  async send(input: SendInput, resolveAttachments: ResolveAttachments, scheduled?: ScheduledSend, track?: TrackAdmission) {
    const key = input.id;
    if (key) return this.duringAdmission(key, async () => this.admit(await this.get(key), input, resolveAttachments, scheduled, track));
    const value = await this.create(input.temporary, scheduled?.name ?? (input.skill ? "" : input.text.trim().split("\n")[0] || input.attachments[0]?.name || ""), input.services);
    return this.duringAdmission(value.id, () => this.admit(value, input, resolveAttachments, scheduled, track));
  }

  private async admit(conversation: Conversation, input: SendInput, resolveAttachments: ResolveAttachments, scheduled?: ScheduledSend, track?: TrackAdmission) {
    const { session, id, temporary, reference } = await this.session(conversation.id);
    const key = conversation.id;
    const alreadyRunning = this.active.has(key);
    if (scheduled && alreadyRunning) throw new Error("The schedule’s conversation is busy. Run it again when the conversation is ready.");
    if (!alreadyRunning) this.active.add(key);
    try {
      track?.check();
      const skill = input.skill ? await this.tools.skill(input.skill) : undefined;
      const argument = input.text.trim();
      const text = skill ? [skill.instructions, argument].filter(Boolean).join("\n\n") : input.text;
      const services = [...new Set([...track ? conversation.services : input.services, ...skill?.services ?? []])];
      const attachments = await resolveAttachments(session, id, temporary, input.attachments);
      const serviceList = (await this.tools.services()).filter(service => services.includes(service.id));
      const selected = conversation.agent || !input.agent ? undefined : this.bindingFor(input.agent);
      const remote = !!(conversation.agent || selected);
      const choice = track ? conversation.model ?? input.model : input.model;
      if (!remote && !choice) throw new Error("Choose a model before sending.");
      if (!alreadyRunning && !remote) await this.configure(key, choice!, input.thinking ?? conversation.thinking ?? "off");
      const title = conversation.title === "New conversation" && !conversation.messages.some(message => message.role === "user")
        ? ((skill ? skillTitle(skill, argument) : argument).split("\n")[0] || input.attachments[0]?.name)?.slice(0, 140) : undefined;
      const invocation = skill && { name: skill.name, description: skill.description, source: skill.source };
      await this.save(key, { ...title ? { title } : {}, metadata: current => ({ updated: Date.now(), services, ...scheduled && !input.id ? { scheduledSkillID: scheduled.id } : {},
        ...selected ? { remoteAgent: selected } : {},
        ...invocation ? { skillInvocations: [...skillsOf(current), { ...invocation, argument, digest: digestOf(text) }] } : {} }) });
      this.tools.servicesChanged(key, services);
      track?.check();
      const content = [...text || !attachments.content.length ? [{ type: "text", text: text || "See attached files." }] : [], ...attachments.content];
      const turnState = remote ? undefined : await this.turnState(key, temporary, attachments.files.map(file => file.id), serviceList, choice, input.thinking ?? conversation.thinking ?? "off");
      if (!alreadyRunning) await scheduled?.bind(key);
      const command = { action: "run", reference, content, turnState, requestID: randomUUID() };
      const start = () => remote ? this.runRemote(key, { content }) : this.run(key, command);
      const run = alreadyRunning ? this.enqueue(key, { text: skill ? argument : input.text, editable: !skill && !track && !scheduled, skill: invocation, attachments: attachments.files }, start) : start();
      track?.submitted(run);
      scheduled?.started(run);
      return { ...await this.get(key), running: true };
    } catch (error) {
      if (!alreadyRunning) this.active.delete(key);
      throw error;
    }
  }

  private bindingFor(selection: AgentSelection): RemoteAgentBinding {
    const agent = this.agents.agent(selection.endpoint);
    if (!agent) throw new Error("Choose one of your agents.");
    const model = selection.model ?? this.agents.newConversationModel(agent.endpoint);
    const levels = this.agents.model(model, agent.endpoint)?.thinkingLevels;
    const thinking = selection.thinking ?? this.agents.defaultThinkingLevels.get(agent.endpoint);
    return { endpoint: agent.endpoint, ...model ? { model } : {}, ...thinking ? { thinkingLevel: levels && !levels.includes(thinking) ? levels.at(-1) : thinking } : {},
      ...selection.folder ? { folder: selection.folder } : {} };
  }

  private runRemote(key: string, input?: { content: JSONObject[]; resend?: boolean }) {
    const turnID = randomUUID();
    this.follows.delete(key);
    const running = LogContext.run({ conversationID: key, turnID }, () => this.remote.run(key, input));
    Log.session.info(`ConversationManager.run conversation=${key} turn=${turnID} action=remote`);
    this.finish(key, running);
    return running;
  }

  async setAgent(key: string, change: { endpoint?: string | null; model?: { provider: string; id: string } | null; thinking?: string | null }) {
    const current = await this.get(key);
    if (current.running) throw new Error("Wait for the reply to finish before changing the agent.");
    if (change.endpoint !== undefined) {
      if (current.messages.length && !current.agent) throw new Error("Conversations that already have messages stay where they started.");
      if (change.endpoint === null) {
        if (current.agent) throw new Error("This conversation already runs on an agent.");
      } else if (!current.agent) {
        await this.save(key, { metadata: { remoteAgent: this.bindingFor({ endpoint: change.endpoint, model: change.model ?? undefined, thinking: change.thinking ?? undefined }) } });
        return this.get(key);
      } else if (current.agent.endpoint !== change.endpoint) throw new Error("This conversation already runs on another agent.");
    }
    if (!current.agent) throw new Error("This conversation does not run on an agent.");
    await this.remote.select(key, { model: change.model, thinking: change.thinking, models: this.agents.models.get(current.agent.endpoint) });
    return this.get(key);
  }

  private run(key: string, command: JSONObject) {
    const turnID = randomUUID();
    this.follows.delete(key);
    const running = LogContext.run({ conversationID: key, turnID }, async () => {
      const { session } = await this.session(key);
      return session.runtime.command<RunResult>(command);
    });
    Log.session.info(`ConversationManager.run conversation=${key} turn=${turnID} action=${String(command.action)}`);
    this.finish(key, running);
    return running;
  }

  async openPage({ id, url, temporary, model, thinking, services }: OpenPage) {
    const key = id ?? (await this.create(temporary, "", services)).id;
    return this.duringAdmission(key, async () => {
      const current = await this.get(key);
      const busy = this.active.has(key);
      const choice = current.model ?? model;
      if (!choice && current.messages.length) throw new Error("Connect a model provider to continue this conversation.");
      this.active.add(key);
      try {
        if (!busy && choice) await this.configure(key, choice, thinking ?? current.thinking ?? "off");
        await this.save(key, { ...current.title === "New conversation" ? { title: url.href.slice(0, 140) } : {}, metadata: { updated: Date.now() } });
        const start = () => this.runPage(key, url);
        if (busy) void this.enqueue(key, { text: url.href, editable: false }, start).catch(() => {});
        else void start();
        return { ...await this.get(key), running: true };
      } catch (error) {
        if (!busy) this.active.delete(key);
        throw error;
      }
    });
  }

  private runPage(key: string, url: URL) {
    this.follows.delete(key);
    const opening = new AbortController();
    this.pages.set(key, opening);
    const running = LogContext.run({ conversationID: key, turnID: randomUUID() }, () => this.page(key, url, opening.signal)).finally(() => this.pages.delete(key));
    this.finish(key, running, false);
    return running;
  }

  private async page(key: string, url: URL, signal: AbortSignal): Promise<RunResult> {
    Log.session.info(`Conversation.runPage start id=${key} host=${url.hostname}`);
    const execution = await this.session(key);
    const { session, reference } = execution;
    const purpose = "Open website";
    const call = { id: randomUUID(), name: this.tools.schema.name, arguments: { purpose, source: pageSource(url, purpose) } };
    const { model } = await this.get(key);
    const record = (messages: ModelMessage[]) => session.runtime.command({ action: model ? "conversationRecord" : "conversationPopulate", reference,
      entries: [{ kind: "ox.native.turn", data: { page: url.href }, model: JSON.parse(JSON.stringify(messages)) as JSONObject[] }] });
    const user: ModelMessage = { role: "user", content: [{ type: "text", text: url.href }], timestamp: Date.now() };
    const assistant: AssistantMessage = { role: "assistant", api: "ox-native", provider: model?.provider ?? "ox", model: model?.id ?? "ox", content: [{ type: "toolCall", ...call }], stopReason: "toolUse",
      timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    if (model) await record([user]);
    this.streams.set(key, { kind: "streaming", partial: assistant });
    await this.publish(key);
    const execute = this.tools.executor({ ...execution, traced: (callID, trace) => this.trace(key, callID, trace) });
    const outcome = await this.tools.browsing(key, url.hostname, () => execute(call, signal))
      .catch((error: unknown): ToolOutcome => ({ content: [{ type: "text", text: errorText(error) }], isError: true }));
    const { content, isError, diagnostics } = outcome;
    const result: ToolResultMessage = { role: "toolResult", toolCallId: call.id, toolName: call.name, content, isError, timestamp: Date.now(),
      details: DurableMessageCodec.toolDetails({ toolCallId: call.id, toolName: call.name, isError, diagnostics, truncated: outcome.truncated, trace: outcome.trace }) };
    await record([...model ? [] : [user], { ...assistant, ...signal.aborted ? { stopReason: "aborted" as const } : {} }, result]);
    if (isError && !signal.aborted) {
      const failure = Array.isArray(diagnostics) ? (diagnostics as { level: string; text: string }[]).findLast(entry => entry.level === "error")?.text : undefined;
      await this.reportProgress(key, pageFailureNote(failure ?? "", url.hostname));
    }
    Log.session.info(`Conversation.runPage end id=${key} navigated=${!isError} stopped=${signal.aborted}`);
    return { receipt: signal.aborted ? { status: "unanswered", reason: "aborted" } : { status: "answered" }, messages: [] };
  }

  private enqueue(key: string, message: Omit<QueuedMessage, "id">, start: () => Promise<RunResult>) {
    const queue = this.submissions.get(key) ?? new ConversationSubmissionQueue(key);
    this.submissions.set(key, queue);
    const submission = queue.append(message, start);
    void this.publish(key).catch(this.report);
    return submission.outcome.promise;
  }

  async cancelQueued(key: string, id: string) {
    if (this.submissions.get(key)?.cancel(id)) await this.publish(key);
    return this.get(key);
  }

  async withdrawQueued(key: string): Promise<Withdrawal | null> {
    const taken = this.submissions.get(key)?.withdraw() ?? [];
    await this.publish(key);
    return taken.length ? { text: taken.map(message => message.text).filter(Boolean).join("\n\n"), attachments: taken.flatMap(message => message.attachments ?? []) } : null;
  }

  async followUser(key: string, intents: FollowIntent[]) {
    this.follows.set(key, intents);
    Log.session.info(`Conversation.follow id=${key} count=${intents.length}`);
    await this.publish(key);
  }

  async reportProgress(key: string, text: string) {
    await this.save(key, { metadata: current => ({ progress: [...progressOf(current), { text, at: Date.now() }] }) });
    Log.session.info(`Conversation.reportProgress id=${key} chars=${text.length}`);
    await this.publish(key);
  }

  private background(key: string) {
    const known = this.backgrounds.get(key);
    if (known) return known;
    const created = new BackgroundExecutions(key, async () => {
      const { session, id, temporary } = await this.session(key);
      if (temporary) throw new OxFunctionError("profile_required", "execute: Temporary conversations can't schedule background executions.", "Ask the user to continue in a Profile stored on this device.");
      return { conversationID: id, command: value => session.runtime.command(value) };
    }, changed => {
      if (this.closed || this.backgrounds.get(key) !== created) return;
      if (changed) void this.publish(key).catch(this.report);
      void this.deliverBackground(key);
    });
    this.backgrounds.set(key, created);
    return created;
  }

  scheduleBackground(key: string, job: BackgroundRequest) { return this.background(key).schedule(job); }

  cancelBackground(key: string, job: string) { return this.background(key).cancel(job); }

  private deliverBackground(key: string) {
    return this.duringAdmission(key, async () => {
      const background = this.backgrounds.get(key);
      const delivery = background?.pendingDelivery;
      if (!background || !delivery || this.closed || this.active.has(key)) return;
      const { jobId: job, requestId } = delivery;
      this.active.add(key);
      try {
        const { reference } = await this.session(key);
        const current = await this.get(key);
        if (!current.model) throw new Error("The conversation has no model.");
        const thinking = current.thinking ?? "off";
        await this.configure(key, current.model, thinking);
        const services = (await this.tools.services()).filter(service => current.services.includes(service.id));
        const turnState = await this.turnState(key, false, [], services, current.model, thinking);
        const previousMessage = current.messages.findLast(message => message.background === job)?.id;
        this.reviewing.set(key, { job, unread: current.unread === true, previousMessage });
        Log.session.info(`Conversation.backgroundFollowUp admitted id=${key} job=${job}`);
        this.run(key, { action: "run", reference, turnState, backgroundJob: job }).then(() => background.markDelivered(job, requestId), () => {});
        await this.publish(key);
      } catch (error) {
        this.reviewing.delete(key);
        this.active.delete(key);
        Log.session.error(`Conversation.backgroundFollowUp rejected id=${key} job=${job} error=${errorText(error)}`);
        this.report(error);
      }
    });
  }

  private async settleReview(key: string) {
    const review = this.reviewing.get(key);
    if (!review) return true;
    this.reviewing.delete(key);
    const latest = (await this.get(key)).messages.findLast(message => message.background === review.job);
    const visible = latest !== undefined && latest.id !== review.previousMessage;
    if (visible) await this.save(key, { metadata: { updated: Date.now() } });
    else if (!review.unread) await this.markRead(key);
    if (!visible) Log.session.info(`Conversation.backgroundFollowUp silent id=${key} job=${review.job}`);
    return visible;
  }

  private startNext(key: string) {
    const queue = this.submissions.get(key);
    const next = queue?.next();
    if (queue?.isEmpty) this.submissions.delete(key);
    if (!next) return false;
    next.start().then(next.outcome.resolve, next.outcome.reject);
    return true;
  }

  private finish(key: string, running: Promise<RunResult>, announced = true) {
    this.observed.set(key, running);
    let ending: TurnEnding | null = null;
    void running.then(async result => {
      const last = result.messages.at(-1);
      const explained = result.failure ?? (last?.role === "assistant" && typeof last.errorMessage === "string" ? last.errorMessage : undefined);
      if (last?.role === "assistant" && last.stopReason === "length") ending = { kind: "failed", message: userFacingError(explained ?? "Model output token limit reached"), reason: "length" };
      else if (result.receipt.status !== "unanswered") return;
      else if (result.receipt.reason === "aborted") ending = { kind: "stopped" };
      else {
        const { session, id } = await this.session(key);
        const failure = result.failure ? undefined : session.host.failure(id);
        const explanation = failure?.message ?? explained;
        Log.session.error(`ConversationManager.run unanswered conversation=${key} reason=${result.receipt.reason ?? "unknown"} error=${explanation ?? "none"}`);
        ending = { kind: "failed", message: userFacingError(explanation ?? ""), reason: "error" };
      }
    }, error => {
      Log.session.error(`ConversationManager.run failed conversation=${key} error=${errorText(error)}`);
      ending = { kind: "failed", message: userFacingError(errorText(error)), reason: "error" };
    }).finally(async () => {
      if (this.observed.get(key) !== running) return;
      this.observed.delete(key);
      this.streams.delete(key);
      this.tools.retire(key);
      const pending = this.pendingModels.get(key);
      this.pendingModels.delete(key);
      if (pending && (!ending || pending.manual)) await this.configure(key, pending.model, pending.thinking).catch(this.report);
      await this.save(key, { metadata: { ending } }).catch(error => Log.session.warning(`ConversationManager.ending unsaved conversation=${key} error=${errorText(error)}`));
      const visible = await this.settleReview(key).catch(error => { Log.session.warning(`ConversationManager.review unsettled conversation=${key} error=${errorText(error)}`); return true; });
      if (this.startNext(key)) return void await this.publish(key).catch(this.report);
      this.active.delete(key);
      this.traces.delete(key);
      await this.publish(key, visible && announced).catch(this.report);
      void this.backgrounds.get(key)?.refresh();
    });
  }

  async retry(key: string) {
    return this.duringAdmission(key, async () => {
      const current = await this.get(key);
      if (current.running || !current.model && !current.agent) throw new Error("This conversation is not ready to retry");
      this.active.add(key);
      try {
        if (current.agent) {
          const last = current.messages.findLast(message => message.role === "user");
          if (!last) throw new Error("There is nothing to retry yet.");
          this.runRemote(key, { content: [{ type: "text", text: last.text || "See attached files." }], resend: true });
          await this.publish(key);
          return;
        }
        if (!current.model) throw new Error("This conversation is not ready to retry");
        await this.configure(key, current.model, current.thinking ?? "off");
        const { reference } = await this.session(key);
        this.run(key, { action: "continue", reference, requestID: randomUUID() });
        await this.publish(key);
      } catch (error) { this.active.delete(key); throw error; }
    });
  }

  stop(key: string, check?: () => void, cascade = true) {
    return this.interrupt(key, cascade, () => {
      check?.();
      this.submissions.get(key)?.cancelAll();
      this.submissions.delete(key);
    });
  }

  stopCurrentTurn(key: string) { return this.interrupt(key, true); }

  private interrupt(key: string, cascade: boolean, prepare?: () => void) {
    return this.duringAdmission(key, async () => {
      const { session, reference } = await this.session(key);
      prepare?.();
      if (!this.pendingModels.get(key)?.manual) this.pendingModels.delete(key);
      const running = this.observed.get(key);
      if (running) {
        this.tools.retire(key);
        const page = this.pages.get(key);
        if (page) page.abort(new Error("Stopped"));
        else if (this.remote.isRunning(key)) await this.remote.stop(key);
        else await session.runtime.command({ action: "abort", reference });
        await running.catch(() => {});
      }
      if (cascade && !key.startsWith(prefix)) await this.children.stopChildren(key);
      Log.session.info(`ConversationManager.stop conversation=${key} running=${!!running} queueDepth=${this.submissions.get(key)?.queuedMessages.length ?? 0}`);
      return !!running;
    });
  }

  pendingModel(key: string) {
    return this.pendingModels.get(key);
  }

  async requestModel(key: string, model: NonNullable<Conversation["model"]>, thinking: Thinking) {
    if (this.active.has(key)) {
      this.pendingModels.set(key, { model, thinking, manual: false });
      return "pending" as const;
    }
    await this.change(key, { model, thinking });
    await this.publish(key).catch(this.report);
    return "applied" as const;
  }

  async change(key: string, input: { title?: string; favorite?: boolean; model?: NonNullable<Conversation["model"]>; thinking?: Thinking; services?: string[] }) {
    await this.save(key, { title: input.title, favorite: input.favorite, ...input.services ? { metadata: { services: input.services } } : {} });
    if (input.services) this.tools.servicesChanged(key, input.services);
    if ((input.model || input.thinking) && this.active.has(key)) {
      const current = await this.get(key);
      const pending = this.pendingModels.get(key);
      const model = input.model ?? pending?.model ?? current.model;
      const thinking = input.thinking ?? pending?.thinking ?? current.thinking ?? "off";
      if (!model) return current;
      this.pendingModels.set(key, { model, thinking, manual: true });
      return { ...current, model, thinking };
    }
    if (input.model || input.thinking) {
      const current = await this.get(key);
      const model = input.model ?? current.model;
      if (model) await this.configure(key, model, input.thinking ?? current.thinking ?? "off");
    }
    return this.get(key);
  }

  async remove(key: string, emptyOnly = false) {
    if (!emptyOnly) {
      this.tools.closeConversation(key);
      if (this.active.has(key)) await this.stop(key);
    }
    return this.duringAdmission(key, async () => {
      const { session, reference } = await this.session(key);
      if (emptyOnly) {
        const value = await this.get(key);
        if (value.running || value.messages.some(message => message.role === "user")) return;
      }
      this.pendingModels.delete(key);
      await session.runtime.command({ action: "applicationDelete", reference });
      if (!emptyOnly) session.runtime.erase();
      session.host.unbind(reference.conversationID);
      this.views.delete(key);
      this.titles.delete(key);
      const wire = this.wireIDs.get(key);
      if (wire) this.wireKeys.delete(wire);
      this.wireIDs.delete(key);
      this.follows.delete(key);
      this.importedFiles.delete(key);
      this.backgrounds.delete(key);
      if (!emptyOnly) this.removed(key);
    });
  }

  async rerun(key: string, entry: number, text: string, resolveAttachments: ResolveAttachments) {
    const current = await this.get(key);
    const target = current.messages.find(message => message.role === "user" && message.parentEntry === entry);
    if (!target || current.running || !current.model) throw new Error("This message can’t be edited right now.");
    const earlier = current.messages.findLast(message => message.parentEntry !== undefined && message.parentEntry < entry);
    const replacement = earlier ? await this.fork(key, earlier.parentEntry) : await this.create(!!current.temporary, "", current.services);
    try {
      if (earlier) await this.save(replacement.id, { metadata: { parent: current.parent } });
      await this.send({ id: replacement.id, text, temporary: !!current.temporary, model: current.model, thinking: current.thinking, services: current.services, attachments: target.attachments ?? [] }, resolveAttachments);
    } catch (error) {
      await this.remove(replacement.id).catch(this.report);
      throw error;
    }
    const { session, reference } = await this.session(key);
    const background = this.backgrounds.get(key);
    for (const job of background?.activeJobs ?? []) await background!.cancel(job.id).catch(this.report);
    this.backgrounds.delete(key);
    await session.runtime.command({ action: "conversationPresent", reference, presentation: { visible: false } });
    this.titles.delete(key);
    this.views.delete(key);
    Log.session.info(`ConversationManager.rerun replaced source=${key} target=${replacement.id} entry=${entry}`);
    return this.get(replacement.id);
  }

  async fork(key: string, entry?: number) {
    const { session, reference, temporary } = await this.session(key);
    const current = await this.get(key);
    const at = entry ?? current.messages.at(-1)?.parentEntry;
    if (at === undefined) throw new Error("Send a message before branching");
    const reply = current.agent ? current.messages.findLast(message => message.parentEntry !== undefined && message.parentEntry <= at && message.role === "assistant") : undefined;
    if (current.agent && !(await this.remote.isBound(key))) throw new Error(remoteNotReached);
    if (current.agent && !reply) throw new Error(remoteNoReply);
    const remoteFork = reply ? await this.remote.fork(key, reply.time) : undefined;
    const forked = await session.runtime.command<{ reference: unknown }>({ action: "conversationFork", reference, entryID: at, title: current.title });
    const target = DurableProfileStore.reference(forked.reference, session.profileID);
    const forkKey = this.key(target.conversationID, temporary);
    const { metadata } = await this.load(key, { limit: 1 });
    const through = current.messages.findLast(message => message.parentEntry === at)?.time ?? Infinity;
    if (remoteFork) await this.save(forkKey, { metadata: { remoteAgent: remoteFork } });
    await this.save(forkKey, { metadata: { parent: key, updated: Date.now(), services: current.services, skillInvocations: skillsOf(metadata),
      progress: progressOf(metadata).filter(note => note.at <= through) } });
    return this.get(forkKey);
  }

  async markRead(key: string) {
    const { session, reference } = await this.session(key);
    const latest = (await this.load(key, { limit: 1 })).entries.at(-1);
    if (latest) await session.runtime.command({ action: "conversationRead", reference, lastReadEntryID: latest.id });
  }

  async exportEntries(key: string) {
    const stored = await this.load(key);
    return stored.entries.filter(entry => entry.model?.length && !["pi.reset", "pi.compaction"].includes(entry.kind))
      .map(({ kind, data, model }) => ({ kind, data, model }));
  }

  async restore() {
    const runtime = this.normal.runtime;
    await runtime.command({ action: "schedulesRecover" }).catch(error => Log.session.warning(`ConversationManager.scheduleRecovery unavailable error=${errorText(error)}`));
    const plan = await runtime.command<{ tasks: JSONObject[]; submissions: JSONObject[]; background: JSONObject[] }>({ action: "recoveryPlan" });
    const keys = new Set<string>();
    for (const item of [...plan.tasks, ...plan.submissions]) {
      const reference = DurableProfileStore.reference(item.reference, this.profile.id);
      const key = this.key(reference.conversationID, false);
      if (keys.has(key)) continue;
      try {
        const current = await this.get(key);
        if (!current.model) throw new Error("Recovered conversation has no model");
        await this.configure(key, current.model, current.thinking ?? "off");
        keys.add(key);
      } catch (error) { this.report(error); }
    }
    const background = new Set(plan.background.map(item => this.key(DurableProfileStore.reference(item.reference, this.profile.id).conversationID, false)));
    for (const key of background) {
      try {
        if (!await this.visible(key)) { background.delete(key); continue; }
        const current = await this.get(key);
        if (!current.model) throw new Error("The conversation has no model.");
        if (!keys.has(key)) await this.configure(key, current.model, current.thinking ?? "off");
        keys.add(key);
      } catch (error) {
        background.delete(key);
        Log.session.warning(`ConversationManager.recovery background unattached conversation=${key} error=${errorText(error)}`);
      }
    }
    const admission = await runtime.command<{ submissions: JSONObject[]; unconfigured: unknown[] }>({ action: "recoveryPlan" });
    if (admission.unconfigured.length) {
      Log.session.error(`ConversationManager.recovery unconfigured=${admission.unconfigured.length}`);
      throw new Error("Recovered native configuration is unavailable; no tasks were resumed");
    }
    const submissions = new Map<string, { id: number; requestID?: string }>();
    for (const item of admission.submissions) {
      const conversationID = (item.reference as JSONObject | undefined)?.conversationID;
      if (typeof item.submissionID !== "number" || typeof conversationID !== "number") continue;
      const key = this.key(conversationID, false);
      if (item.submissionID > (submissions.get(key)?.id ?? -1)) submissions.set(key, { id: item.submissionID, requestID: typeof item.requestID === "string" ? item.requestID : undefined });
    }
    for (const [key, submission] of submissions) {
      const { reference } = await this.session(key);
      this.active.add(key);
      this.run(key, { action: "resumeExisting", reference, submissionID: submission.id, ...submission.requestID ? { requestID: submission.requestID } : {} });
    }
    const first = [...keys][0];
    if (!submissions.size && first) await runtime.command({ action: "resume", reference: (await this.session(first)).reference });
    for (const key of background) void this.background(key).refresh();
    await this.resumeRemote(submissions);
    Log.session.info(`ConversationManager.recovery attached=${keys.size} submissions=${submissions.size} background=${background.size}`);
  }

  private async resumeRemote(skip: Map<string, unknown>) {
    const detached: string[] = [];
    await this.list((summary, metadata) => { if (remoteAgentBinding(metadata)?.detached && !skip.has(summary.id)) detached.push(summary.id); });
    for (const key of detached) {
      this.active.add(key);
      Log.session.info(`Conversation.remote resuming conversation=${key}`);
      this.runRemote(key);
    }
  }

  async close() {
    this.closed = true;
    this.agents?.close();
    for (const timer of [...this.batching.values(), ...this.tracePublishes.values()]) clearTimeout(timer);
    const temporary = this.temporarySession;
    this.temporarySession = undefined;
    await Promise.allSettled([this.normal && DurableProfileStore.close(this.normal), temporary?.then(session => DurableProfileStore.close(session))]);
  }
}
