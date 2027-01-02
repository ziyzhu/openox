import { randomUUID } from "node:crypto";
import { Log, errorText } from "../../Diagnostics/Logging";
import { decodeRemoteGitStatus, remoteAgentBinding, remoteGitSummary, type AgentModelReference, type RemoteAgentBinding, type RemoteGitRepository } from "../Agent/Connection/RemoteAgentBinding";
import { RemoteAgentError, sameSelection, type RemoteAgentClient, type RemoteAgentInbound, type RemoteAgentSelection } from "../Agent/Connection/RemoteAgentClient";
import type { RemoteAgentDirectory } from "../Agent/Connection/RemoteAgentDirectory";
import { RemoteAgentEvents } from "../Agent/Connection/RemoteAgentEvents";
import { llmFailureKind } from "../Agent/LLM/ProviderClient";
import { isProviderUsageLimit } from "../Agent/LLM/LLMRetry";
import type { ToolCall, ToolOutcome } from "../Durable/DurableAgentHost";
import type { JSONObject } from "../Durable/DurableRuntime";
import type { RunResult } from "./ConversationManager";

export const remoteEndedAway = "The agent finished or restarted while Ox was away, so the end of this reply couldn't be shown. Send a message to continue.";
export const remoteNotDelivered = "This message didn't reach the agent. Send it again.";
export const remoteNotReached = "This conversation hasn't reached the agent yet.";
export const remoteDisconnected = "The agent disconnected";
export const remoteNoReply = "There's no reply to branch from yet.";
const thinkingOrder = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const appleReferenceEpoch = 978307200;
const reattachAttempts = 5;
const stopGraceMs = 30000;

export type RemotePrompt = { kind: "approval" | "choice"; title: string; detail: string; choices: string[]; custom: boolean };

export type RemoteHost = {
  readonly directory: RemoteAgentDirectory;
  prepare(key: string): Promise<{ context: JSONObject; tools: JSONObject[]; toolName: string }>;
  record(key: string, entries: JSONObject[]): Promise<void>;
  execute(key: string, call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
  ask(key: string, prompt: RemotePrompt, signal: AbortSignal): Promise<string>;
  readBinding(key: string): Promise<RemoteAgentBinding | undefined>;
  updateBinding(key: string, change: (binding: RemoteAgentBinding) => RemoteAgentBinding): Promise<void>;
  streamed(key: string, partial: JSONObject | undefined): void;
};

export type RemoteInput = { content: JSONObject[]; resend?: boolean };
export type RemoteAttachVerdict = "missed" | "skipAhead" | "notDelivered" | "replay";

export function remoteAttachVerdict(opened: { seq?: number; replay?: string; state?: string; delivered?: boolean }, since: number | undefined, awaitingDelivery: boolean): RemoteAttachVerdict {
  const running = opened.state === "running";
  const seq = opened.seq ?? 0;
  if (since !== undefined && seq < since) return "missed";
  if (opened.replay === "gap") return running ? "skipAhead" : "missed";
  if (awaitingDelivery && opened.delivered === false && !running) return "notDelivered";
  return "replay";
}

export function clampedThinkingLevel(level: string | undefined, supported: string[]) {
  if (level === undefined || supported.includes(level)) return level;
  const wanted = thinkingOrder.indexOf(level);
  if (wanted < 0) return supported.at(-1);
  return [...supported].sort((a, b) => Math.abs(thinkingOrder.indexOf(a) - wanted) - Math.abs(thinkingOrder.indexOf(b) - wanted))[0];
}

export function remoteModelFailure(message: JSONObject, agent: string, fallbackProvider?: string) {
  const detail = typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage : "The model did not finish the response.";
  const provider = typeof message.provider === "string" ? message.provider : fallbackProvider ?? "The model provider";
  const model = typeof message.model === "string" ? message.model : "This model";
  if (isProviderUsageLimit(detail)) return `${model} on ${agent} has reached its usage limit. Try again after the limit resets, or switch this conversation to another model.`;
  switch (llmFailureKind(detail)) {
    case "authentication": return `${agent} couldn't sign in to ${provider}: ${detail}. Log in again on that computer with ox agent login, then retry.`;
    case "rateLimited": case "network": return detail;
    case "contextOverflow": return `This conversation is too long for ${model} on ${agent}: ${detail}`;
    default: return `${provider} error on ${agent}: ${detail}`;
  }
}

export function remoteFailure(error: unknown, agent: string) {
  if (error instanceof RemoteAgentError && (error.kind === "disconnected" || error.kind === "timedOut")) return `${agent} is unreachable. Make sure ox agent serve is running there, then try again.`;
  const first = errorText(error).split("\n")[0];
  return first || "The agent did not answer";
}

const text = (value: unknown) => typeof value === "string" ? value : undefined;
const fields = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as JSONObject : undefined;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

type Outcome = { kind: "done" } | { kind: "aborted" } | { kind: "failed"; message: string };
type Running = { controller: AbortController; client: RemoteAgentClient; id?: string; stopped: boolean };

export class RemoteRuns {
  private running = new Map<string, Running>();

  constructor(private readonly host: RemoteHost) {}

  isRunning(key: string) { return this.running.has(key); }

  async isBound(key: string) { return !!(await this.host.readBinding(key))?.conversationID; }

  async run(key: string, input?: RemoteInput): Promise<RunResult> {
    const started = performance.now();
    const binding = await this.host.readBinding(key);
    if (!binding) throw new Error("This conversation does not run on an agent.");
    const agent = this.host.directory.displayName(binding.endpoint);
    const client = this.host.directory.client(binding.endpoint);
    const running: Running = { controller: new AbortController(), client, stopped: false };
    this.running.set(key, running);
    const messages: JSONObject[] = [];
    let outcome: Outcome = { kind: "failed", message: "The agent did not answer" };
    try {
      await this.host.updateBinding(key, current => ({ ...current, detached: true }));
      const { context, tools, toolName } = await this.host.prepare(key);
      const id = await this.open(key, binding, client, context, tools, input === undefined);
      running.id = id;
      const inbound = client.inbound(id);
      client.setToolHandler((params, signal) => this.callTool(key, toolName, params, signal), id);
      try {
        const current = await this.host.readBinding(key) ?? binding;
        await this.apply(client, id, { model: current.model, thinking: current.thinkingLevel });
        let outstanding: string | undefined;
        let sentAt: number | undefined;
        if (input) {
          const request = this.request(input.content);
          outstanding = randomUUID();
          sentAt = client.latestSeq(id);
          if (!input.resend) await this.host.record(key, [this.userEntry(input.content, request.text)]);
          const sent = fields(await client.call("conversations.send", { id, text: request.text, context, messageId: outstanding, ...request.images.length ? { images: request.images } : {} }));
          if (text(sent?.disposition) === "handled") outcome = { kind: "done" };
        }
        if (outcome.kind !== "done") outcome = await this.consume(key, running, id, inbound, context, tools, messages, outstanding, sentAt);
      } finally {
        client.setToolHandler(undefined, id);
        inbound.end();
      }
    } catch (error) {
      outcome = running.stopped ? { kind: "aborted" } : { kind: "failed", message: remoteFailure(error, agent) };
      if (outcome.kind === "failed") Log.session.error(`Conversation.remote failed conversation=${key} endpoint=${binding.endpoint} error=${errorText(error)}`);
    } finally {
      running.controller.abort();
      this.running.delete(key);
      this.host.streamed(key, undefined);
      await this.host.updateBinding(key, current => ({ ...current, detached: false, lastSeq: client.latestSeq(running.id ?? "") ?? current.lastSeq })).catch(error => Log.session.warning(`Conversation.remote unsaved conversation=${key} error=${errorText(error)}`));
    }
    Log.session.info(`Conversation.remote finished conversation=${key} endpoint=${binding.endpoint} outcome=${outcome.kind} durationMs=${Math.round(performance.now() - started)}`);
    if (outcome.kind === "done") return { receipt: { status: "answered" }, messages };
    if (outcome.kind === "aborted") return { receipt: { status: "unanswered", reason: "aborted" }, messages };
    return { receipt: { status: "unanswered", reason: "failed" }, messages, failure: outcome.message };
  }

  async stop(key: string) {
    const running = this.running.get(key);
    if (!running) return false;
    running.stopped = true;
    if (!running.id) {
      running.controller.abort();
      return true;
    }
    running.client.setToolHandler(undefined, running.id);
    const grace = setTimeout(() => running.controller.abort(), stopGraceMs);
    running.controller.signal.addEventListener("abort", () => clearTimeout(grace), { once: true });
    await running.client.stop(running.id).catch(error => Log.session.warning(`Conversation.remote stopFailed conversation=${key} error=${errorText(error)}`));
    return true;
  }

  async select(key: string, change: { model?: AgentModelReference | null; thinking?: string | null; models?: { reference: AgentModelReference; thinkingLevels: string[] }[] }) {
    let selection: RemoteAgentSelection = {};
    let endpoint = "";
    let id: string | undefined;
    await this.host.updateBinding(key, binding => {
      const model = change.model === null ? undefined : change.model ?? binding.model;
      const levels = change.models?.find(item => item.reference.provider === model?.provider && item.reference.id === model?.id)?.thinkingLevels;
      const requested = change.thinking === null ? undefined : change.thinking ?? binding.thinkingLevel;
      const thinkingLevel = levels ? clampedThinkingLevel(requested, levels) : requested;
      selection = { model, thinking: thinkingLevel };
      endpoint = binding.endpoint;
      id = binding.conversationID;
      const { model: _model, thinkingLevel: _thinking, ...rest } = binding;
      return { ...rest, ...model ? { model } : {}, ...thinkingLevel ? { thinkingLevel } : {} };
    });
    if (id && this.running.get(key) === undefined) {
      const client = this.host.directory.client(endpoint);
      if (client.isOpen(id)) await this.apply(client, id, selection).catch(error => Log.session.warning(`Conversation.remote selectionFailed conversation=${key} error=${errorText(error)}`));
    }
    return selection;
  }

  async repositoryRequest(key: string, operation: "status" | "diff" | "commit" | "switch", root: string, extra: JSONObject = {}) {
    const binding = await this.host.readBinding(key);
    if (!binding?.conversationID) throw new Error(remoteNotReached);
    if (!binding.repositories?.some(item => item.root === root)) throw new Error("This conversation hasn't used that repository.");
    try {
      const result = await this.host.directory.client(binding.endpoint).call("repositories." + operation, { id: binding.conversationID, root, ...extra }, 30000);
      const status = fields(result);
      if ((operation === "status" || operation === "switch") && status && typeof status.ahead === "number") {
        const summary = remoteGitSummary(decodeRemoteGitStatus(status));
        await this.host.updateBinding(key, current => ({ ...current, repositories: (current.repositories ?? []).map(item => item.root === root ? { ...item, summary } : item) }));
      }
      return result;
    } catch (error) {
      if (error instanceof RemoteAgentError && error.isMissingRepository) {
        await this.host.updateBinding(key, current => ({ ...current, repositories: (current.repositories ?? []).filter(item => item.root !== root) }));
      }
      throw error;
    }
  }

  async fork(key: string, through: number): Promise<RemoteAgentBinding> {
    const binding = await this.host.readBinding(key);
    const conversationID = binding?.conversationID;
    if (!binding || !conversationID) throw new Error(remoteNotReached);
    let forked: JSONObject | undefined;
    try {
      forked = fields(await this.host.directory.client(binding.endpoint).call("conversations.fork", { id: conversationID, through }, 30000));
    } catch (error) {
      if (error instanceof RemoteAgentError && error.code === -32601) throw new Error(`Update ox on ${this.host.directory.displayName(binding.endpoint)} to branch this conversation.`);
      throw error;
    }
    const forkID = text(forked?.id);
    if (!forkID) throw RemoteAgentError.invalidResponse("conversations.fork");
    Log.session.info(`Conversation.remote forked conversation=${key} remote=${conversationID} fork=${forkID}`);
    const { lastSeq: _seq, detached: _detached, ...rest } = binding;
    return { ...rest, conversationID: forkID, cwd: text(forked?.cwd) ?? binding.cwd };
  }

  private request(content: JSONObject[]) {
    const parts = content.flatMap(block => block.type === "text" && typeof block.text === "string" ? [block.text] : []);
    const images = content.flatMap(block => block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string" ? [{ data: block.data, mimeType: block.mimeType }] : []);
    return { text: parts.join("\n"), images };
  }

  private userEntry(content: JSONObject[], intent: string): JSONObject {
    const now = Date.now();
    return { kind: "ox.native.turn", model: [{ role: "user", content, timestamp: now }],
      data: { turn: { id: randomUUID().toUpperCase(), type: "user", user: { intent, attachments: [], at: now / 1000 - appleReferenceEpoch } } } };
  }

  private replyEntry(message: JSONObject, turn: string): JSONObject {
    return { kind: "ox.native.turn", model: [message], data: { turn: { id: turn } } };
  }

  private async open(key: string, binding: RemoteAgentBinding, client: RemoteAgentClient, context: JSONObject, tools: JSONObject[], resuming: boolean) {
    const known = binding.conversationID;
    if (known) {
      if (client.isOpen(known)) return known;
      const opened = fields(await client.call("conversations.open", { id: known, context, tools, omitMessages: true, ...resuming && binding.lastSeq !== undefined ? { since: binding.lastSeq } : {} }));
      client.markOpen(known, typeof opened?.seq === "number" ? opened.seq : binding.lastSeq ?? 0);
      return known;
    }
    const created = fields(await client.call("conversations.new", { context, tools, ...binding.folder ? { cwd: binding.folder } : {},
      ...binding.model ? { model: binding.model } : {}, ...binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {} }));
    const id = text(created?.id);
    if (!id) throw RemoteAgentError.invalidResponse("conversations.new");
    client.markOpen(id, 0);
    client.markApplied({ model: binding.model, thinking: binding.thinkingLevel }, id);
    const reference = fields(created?.model);
    const model = binding.model ?? (text(reference?.provider) && text(reference?.id) ? { provider: text(reference?.provider)!, id: text(reference?.id)! } : undefined);
    await this.host.updateBinding(key, current => ({ ...current, conversationID: id, cwd: text(created?.cwd), ...model ? { model } : {} }));
    Log.session.info(`Conversation.remote created conversation=${key} agentConversation=${id}`);
    return id;
  }

  private async apply(client: RemoteAgentClient, id: string, selection: RemoteAgentSelection) {
    const applied = client.appliedSelection(id);
    if (sameSelection(applied, selection)) return;
    if (selection.model && (applied?.model?.provider !== selection.model.provider || applied.model.id !== selection.model.id)) {
      await client.call("conversations.setModel", { id, provider: selection.model.provider, model: selection.model.id });
    }
    if (selection.thinking && applied?.thinking !== selection.thinking) await client.call("conversations.setThinking", { id, level: selection.thinking });
    client.markApplied(selection, id);
  }

  private async consume(key: string, running: Running, id: string, inbound: AsyncIterable<RemoteAgentInbound>, context: JSONObject, tools: JSONObject[],
    messages: JSONObject[], outstanding: string | undefined, sentAt: number | undefined): Promise<Outcome> {
    const { client } = running;
    const agent = this.host.directory.displayName(client.endpoint);
    const events = new RemoteAgentEvents();
    const turn = randomUUID().toUpperCase();
    const answered = new Set<string>();
    let lastSeq = client.latestSeq(id);
    for await (const item of inbound) {
      if (running.controller.signal.aborted) return { kind: "aborted" };
      switch (item.kind) {
        case "event": {
          if (item.seq !== undefined && item.seq <= (lastSeq ?? 0)) break;
          if (item.seq !== undefined) lastSeq = item.seq;
          const event = fields(item.event);
          if (!event) break;
          await this.repository(key, event);
          const change = events.receive(event);
          if (change.live) this.host.streamed(key, change.live);
          if (change.finished) {
            messages.push(change.finished);
            await this.host.record(key, [this.replyEntry(change.finished, turn)]);
            this.host.streamed(key, undefined);
          }
          if (change.progress.kind === "settled") {
            const failed = events.lastAssistant?.stopReason === "error" ? events.lastAssistant : undefined;
            if (change.progress.aborted) return { kind: "aborted" };
            return failed ? { kind: "failed", message: remoteModelFailure(failed, agent, undefined) } : { kind: "done" };
          }
          break;
        }
        case "prompt": {
          const promptID = text(item.params.promptId);
          if (promptID && !answered.has(promptID)) {
            answered.add(promptID);
            void this.answer(key, running, id, item.params);
          }
          break;
        }
        case "changed":
          if (item.params.state === "exited") return { kind: "failed", message: text(item.params.error) ?? "The agent process exited" };
          break;
        case "disconnected": {
          if (client.isOpen(id)) break;
          if (client.isClosed) return running.stopped ? { kind: "aborted" } : { kind: "failed", message: remoteDisconnected };
          const verdict = await this.reattach(running, id, context, tools, lastSeq, outstanding, sentAt);
          if (verdict) return verdict;
          break;
        }
      }
    }
    return running.stopped ? { kind: "aborted" } : { kind: "failed", message: remoteDisconnected };
  }

  private async reattach(running: Running, id: string, context: JSONObject, tools: JSONObject[], since: number | undefined, outstanding: string | undefined, sentAt: number | undefined): Promise<Outcome | undefined> {
    const { client } = running;
    for (let attempt = 1; attempt <= reattachAttempts; attempt++) {
      await client.waitUntilOpen(running.controller.signal);
      if (running.controller.signal.aborted) return { kind: "aborted" };
      if (client.isClosed) return { kind: "failed", message: remoteDisconnected };
      try {
        const opened = fields(await client.call("conversations.open", { id, context, tools, omitMessages: true, ...since !== undefined ? { since } : {}, ...outstanding ? { pendingMessageId: outstanding } : {} }));
        const seq = typeof opened?.seq === "number" ? opened.seq : 0;
        client.markOpen(id, seq);
        const verdict = remoteAttachVerdict({ seq, replay: text(opened?.replay), state: text(opened?.state), delivered: typeof opened?.delivered === "boolean" ? opened.delivered : undefined },
          since, outstanding !== undefined && since === sentAt);
        Log.session.info(`Conversation.remote reattached agentConversation=${id} attempt=${attempt} verdict=${verdict}`);
        if (verdict === "missed") return { kind: "failed", message: remoteEndedAway };
        if (verdict === "notDelivered") return { kind: "failed", message: remoteNotDelivered };
        if (verdict === "skipAhead") client.markOpen(id, seq);
        return undefined;
      } catch (error) {
        Log.session.info(`Conversation.remote reattachRetry agentConversation=${id} attempt=${attempt} error=${errorText(error)}`);
        await sleep(2000, running.controller.signal);
      }
    }
    return { kind: "failed", message: remoteDisconnected };
  }

  private async repository(key: string, event: JSONObject) {
    if (event.type === "git_repository") {
      const value = fields(event.repository);
      if (!value || typeof value.root !== "string" || typeof value.name !== "string") return;
      const repository = value as unknown as RemoteGitRepository;
      await this.host.updateBinding(key, binding => {
        const existing = binding.repositories ?? [];
        const repositories = existing.some(item => item.root === repository.root) ? existing.map(item => item.root === repository.root ? repository : item) : [...existing, repository];
        return { ...binding, repositories };
      });
    } else if (event.type === "git_repository_removed" && typeof event.root === "string") {
      await this.host.updateBinding(key, binding => ({ ...binding, repositories: (binding.repositories ?? []).filter(item => item.root !== event.root) }));
    }
  }

  private async callTool(key: string, toolName: string, params: Record<string, unknown>, signal: AbortSignal) {
    const name = text(params.name);
    if (name !== toolName) return { content: [{ type: "text", text: `Unknown Ox tool ${name ?? ""}` }], isError: true };
    const outcome = await this.host.execute(key, { id: text(params.toolCallId) ?? randomUUID(), name, arguments: params.args ?? {} }, signal);
    return { content: outcome.content, isError: outcome.isError };
  }

  private async answer(key: string, running: Running, id: string, params: Record<string, unknown>) {
    const promptID = text(params.promptId);
    if (!promptID) return;
    const detail = [text(params.title), text(params.message)].filter(Boolean).join("\n\n");
    const title = text(params.title) ?? "The agent has a question";
    let response: JSONObject;
    try {
      const signal = running.controller.signal;
      switch (text(params.method)) {
        case "confirm": response = { confirmed: await this.host.ask(key, { kind: "approval", title, detail, choices: ["Allow", "Deny"], custom: false }, signal) === "Allow" }; break;
        case "select": {
          const options = Array.isArray(params.options) ? params.options.filter((option): option is string => typeof option === "string") : [];
          response = { value: await this.host.ask(key, { kind: "choice", title, detail, choices: options, custom: false }, signal) };
          break;
        }
        default: response = { value: await this.host.ask(key, { kind: "choice", title, detail, choices: [], custom: true }, signal) };
      }
    } catch (error) {
      Log.session.info(`Conversation.remote promptDeclined conversation=${key} error=${errorText(error)}`);
      response = text(params.method) === "confirm" ? { confirmed: false } : { cancelled: true };
    }
    await running.client.call("conversations.respond", { id, promptId: promptID, ...response }).catch(error => Log.session.error(`Conversation.remote respondFailed conversation=${key} error=${errorText(error)}`));
  }
}

export { remoteAgentBinding };
