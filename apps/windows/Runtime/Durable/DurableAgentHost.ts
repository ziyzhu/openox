import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Context, ImageContent, Model, TextContent, Tool } from "@earendil-works/pi-ai";
import { Log, LogContext, errorText } from "../../Diagnostics/Logging";
import { DurableMessageCodec, type TransientAttachment } from "./DurableMessageCodec";
import type { DurableRuntime, JSONObject } from "./DurableRuntime";
import type { RecordedTrace } from "../Conversations/InvocationPreview";
import type { BackgroundOutcome, BackgroundRun } from "../Conversations/BackgroundExecutions";
import { newID } from "../Storage/StorageRoot";

export type ToolCall = { id: string; name: string; arguments: unknown };
export type ToolOutcome = { content: (TextContent | ImageContent)[]; isError: boolean; diagnostics?: unknown; truncated?: boolean; trace?: RecordedTrace; terminate?: boolean; transientAttachments?: TransientAttachment[] };
export type StreamOptions = { maxTokens?: number; cacheRetention?: "none" | "short" | "long"; signal: AbortSignal };
export type AgentConfiguration = {
  model: Model<Api>;
  providerID: string;
  tools: Tool[];
  stream(context: Context, options: StreamOptions): AssistantMessageEventStream;
  execute(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
  events(events: JSONObject[]): void;
  background?: { run(job: BackgroundRun, signal: AbortSignal): Promise<BackgroundOutcome>; changed(): void };
};
export type FileBackendOwner = {
  fileBackend(operation: string, path: string, args: JSONObject, signal: AbortSignal): Promise<unknown>;
};

type Generation =
  | { kind: "idle" }
  | { kind: "generated"; calls: Map<string, ToolCall> }
  | { kind: "recovering"; assistantEntryID: number; task: Promise<Map<string, ToolCall>> };
type Binding = { runtime: DurableRuntime; runtimeProfileID: string; configuration: AgentConfiguration; generation: Generation; assistant?: AssistantMessage; turnID?: string };
type Capability = { owner: FileBackendOwner; operation: string; roots: Set<string>; controller: AbortController };

const outputByteLimit = 128 * 1024;
const backendOperations = ["info", "list", "read", "write", "rm", "activate", "mkdir", "move", "copy"];

export class DurableAgentHost {
  private bindings = new Map<number, Binding>();
  private capabilities = new Map<string, Capability>();

  bind(conversationID: number, runtime: DurableRuntime, runtimeProfileID: string, configuration: AgentConfiguration) {
    if (!Number.isSafeInteger(conversationID) || conversationID < 0) throw new Error("Invalid Pi conversation identity");
    const previous = this.bindings.get(conversationID);
    if (previous && (previous.runtime !== runtime || previous.runtimeProfileID !== runtimeProfileID)) throw new Error("Native conversation cannot change its immutable Profile route");
    this.bindings.set(conversationID, { runtime, runtimeProfileID, configuration, generation: { kind: "idle" }, turnID: LogContext.current().turnID });
  }

  unbind(conversationID: number) { this.bindings.delete(conversationID); }

  failure(conversationID: number): { message: string; aborted: boolean } | undefined {
    const assistant = this.bindings.get(conversationID)?.assistant;
    if (!assistant) return;
    if (assistant.stopReason === "aborted") return { message: "aborted", aborted: true };
    return assistant.errorMessage ? { message: assistant.errorMessage, aborted: false } : undefined;
  }

  async fileSystem(owner: FileBackendOwner, runtime: DurableRuntime, profileID: string, reference: JSONObject | null, operation: string,
    args: JSONObject, mounts: { path: string; access: string }[], signal?: AbortSignal) {
    if (this.capabilities.size >= 128) throw new Error("Too many concurrent filesystem capabilities");
    const capability = newID();
    const controller = new AbortController();
    this.capabilities.set(capability, { owner, operation, roots: new Set(mounts.map(mount => mount.path)), controller });
    const abort = () => {
      controller.abort();
      void runtime.command({ action: "filesystemAbort", capability }).catch(error => Log.agent.warning(`Filesystem.abort failed error=${errorText(error)}`));
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const result = await runtime.command({ action: "filesystem", profileID, capability, operation, arguments: args, fileMounts: mounts, reference });
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.capabilities.delete(capability);
    }
  }

  async handle(method: string, params: JSONObject, stream: (event: unknown) => void, signal: AbortSignal): Promise<unknown> {
    if (method === "fileBackend") return this.fileBackend(params, signal);
    if (method.startsWith("background")) return this.background(method, params, signal);
    const conversationID = params.conversationID;
    const binding = typeof conversationID === "number" ? this.bindings.get(conversationID) : undefined;
    if (!binding || typeof conversationID !== "number") throw new Error("Native conversation is not attached");
    const reference = params.reference as JSONObject | undefined;
    if (reference?.profileID !== binding.runtimeProfileID || reference?.conversationID !== conversationID) throw new Error("Native capability belongs to another Profile/conversation route");
    return LogContext.run({ conversationID: `${binding.runtimeProfileID}/${conversationID}`, turnID: binding.turnID }, () => {
      switch (method) {
        case "agentEvents": return this.receive(binding, params.events);
        case "nativeModel": return this.model(conversationID, binding, params, stream, signal);
        case "nativeTool": return this.tool(conversationID, binding, params, signal);
        default: throw new Error("Native capability unavailable");
      }
    });
  }

  private async background(method: string, params: JSONObject, signal: AbortSignal) {
    const { conversationID, jobID, purpose, source } = params;
    const reference = params.reference as JSONObject | undefined;
    const binding = typeof conversationID === "number" ? this.bindings.get(conversationID) : undefined;
    const owner = binding && reference?.profileID === binding.runtimeProfileID && reference.conversationID === conversationID ? binding.configuration.background : undefined;
    switch (method) {
      case "backgroundAvailable": return { available: !!owner };
      case "backgroundChanged": owner?.changed(); return null;
      case "backgroundRun":
        if (!owner || typeof jobID !== "string" || typeof purpose !== "string" || typeof source !== "string") throw new Error("Background execution owner is unavailable");
        return owner.run({ jobID, purpose, source }, signal);
      default: throw new Error("Native capability unavailable");
    }
  }

  private async fileBackend(params: JSONObject, signal: AbortSignal) {
    const token = params.capability, path = params.path, operation = params.op;
    const capability = typeof token === "string" ? this.capabilities.get(token) : undefined;
    const root = typeof path === "string" ? path.split("/")[0] ?? "" : "";
    const target = typeof params.to === "string" ? params.to.split("/")[0] ?? "" : undefined;
    if (!capability || capability.controller.signal.aborted || typeof path !== "string" || typeof operation !== "string" ||
      !(capability.roots.has(root) || ["read", "activate"].includes(operation) && capability.roots.has("")) ||
      target !== undefined && !capability.roots.has(target) || !backendOperations.includes(operation)) {
      Log.agent.error(`Filesystem.capability.rejected known=${!!capability} cancelled=${capability?.controller.signal.aborted ?? false} operation=${String(operation)} path=${String(path)} roots=${[...capability?.roots ?? []].sort().join(",")}`);
      throw new Error("Filesystem backend capability is expired or outside its scope");
    }
    if (operation === "write" && !["write", "edit"].includes(capability.operation)) throw new Error("Filesystem capability cannot write");
    if (["rm", "mkdir", "move", "copy"].includes(operation) && capability.operation !== operation) throw new Error(`Filesystem capability cannot ${operation}`);
    if (operation === "activate" && capability.operation !== "read") throw new Error("Filesystem search cannot activate skills");
    if (params.includeImage === true && (operation !== "read" || capability.operation !== "read")) throw new Error("Filesystem capability cannot read images");
    const combined = AbortSignal.any([signal, capability.controller.signal]);
    const result = await capability.owner.fileBackend(operation, path, params, combined);
    if (capability.controller.signal.aborted) throw new Error("Filesystem backend scope expired during the operation");
    return result;
  }

  private async model(conversationID: number, binding: Binding, params: JSONObject, stream: (event: unknown) => void, signal: AbortSignal) {
    const config = binding.configuration;
    const compaction = params.purpose === "compaction";
    const options = (params.streamOptions ?? {}) as { maxTokens?: number; cacheRetention?: StreamOptions["cacheRetention"] };
    const messages = await DurableMessageCodec.modelMessages((params.messages ?? []) as JSONObject[], config.model, binding.runtime, binding.runtimeProfileID);
    const tools = ((params.tools ?? []) as Tool[]).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
    if (!compaction) binding.generation = { kind: "idle" };
    const started = performance.now();
    let firstToken: number | undefined;
    let completion: AssistantMessage | undefined;
    let outputBytes = 0;
    Log.agent.info(`PiDurable native model start durable=${conversationID} profile=${binding.runtimeProfileID} provider=${config.providerID} model=${config.model.id} messages=${messages.length} tools=${tools.length}`);
    try {
      const response = config.stream({ systemPrompt: typeof params.systemPrompt === "string" ? params.systemPrompt : undefined, messages, tools },
        { maxTokens: options.maxTokens && options.maxTokens > 0 ? options.maxTokens : undefined, cacheRetention: options.cacheRetention, signal });
      for await (const received of response) {
        signal.throwIfAborted();
        const delta = "delta" in received && typeof received.delta === "string" ? received.delta : "";
        outputBytes += Buffer.byteLength(delta);
        if (delta && firstToken === undefined) firstToken = performance.now() - started;
        const limited = outputBytes > outputByteLimit && delta && "partial" in received
          ? { type: "done", reason: "length", message: { ...received.partial, stopReason: "length" } } as AssistantMessageEvent : undefined;
        const event = limited ?? received;
        if (event.type === "done") completion = event.message;
        if (event.type === "error") completion = event.error;
        if (!compaction && event.type === "done") binding.generation = { kind: "generated", calls: new Map(DurableMessageCodec.toolCalls(event.message).map(call => [call.id, call])) };
        stream(event);
        if (limited) {
          Log.agent.warning(`PiDurable native output limit durable=${conversationID} provider=${config.providerID} model=${config.model.id} bytes=${outputBytes}`);
          break;
        }
      }
    } finally {
      const duration = Math.round(performance.now() - started);
      const usage = completion?.usage;
      const decode = firstToken === undefined ? 0 : duration - firstToken;
      const throughput = usage && decode > 0 ? (usage.output * 1000 / decode).toFixed(1) : "n/a";
      Log.agent.info(`AgentModel.end purpose=${compaction ? "compaction" : "generation"} provider=${config.providerID} model=${config.model.id} outcome=${completion?.stopReason ?? (signal.aborted ? "aborted" : "error")} durationMs=${duration} ttftMs=${firstToken === undefined ? "n/a" : Math.round(firstToken)} tokensPerSecond=${throughput} input=${usage?.input ?? 0} output=${usage?.output ?? 0} cacheRead=${usage?.cacheRead ?? 0}`);
    }
    return null;
  }

  private async tool(conversationID: number, binding: Binding, params: JSONObject, signal: AbortSignal) {
    const calls = await this.calls(binding, params);
    const name = params.name, callID = params.callID;
    const requested = typeof callID === "string" ? calls.get(callID) : undefined;
    if (!requested || requested.name !== name) throw new Error("Native tool call does not match its provider generation");
    const call = { ...requested, arguments: params.arguments } as ToolCall;
    signal.throwIfAborted();
    const outcome = await binding.configuration.execute(call, signal);
    if (outcome.terminate && calls.size > 1) throw new Error("Pi Durable cannot terminate a multi-tool round from one native result; the effect may have completed. Inspect before retrying");
    const content: unknown[] = [];
    const attachments = [...outcome.transientAttachments ?? []];
    for (const block of outcome.content) {
      if (block.type === "image") attachments.push({ kind: "image", mimeType: block.mimeType, displayName: "image", data: Buffer.from(block.data, "base64") });
      else content.push(block);
    }
    try {
      for (const attachment of attachments) {
        const extension = attachment.mimeType === "text/plain" ? "txt" : attachment.mimeType.split("/")[1]?.replace("jpeg", "jpg").replace(/[^a-z0-9]/g, "") || "bin";
        const publication = attachment.reference
          ? await binding.runtime.command<JSONObject>({ action: "fileStat", path: attachment.reference })
          : await binding.runtime.publishFile(attachment.data, `media-${newID()}.${extension}`, params.reference as { conversationID?: number });
        const receipt = publication.file as JSONObject | null | undefined;
        if (!receipt) throw new Error("Attachment file unavailable");
        content.push(DurableMessageCodec.transientReference(attachment, receipt, binding.runtimeProfileID));
      }
    } catch (error) {
      Log.agent.error(`PiDurable media publication failed durable=${conversationID} call=${call.id} error=${errorText(error)}`);
      throw new Error(`Native tool completed but its media could not be committed: ${errorText(error)}. Inspect before retrying`);
    }
    const details = DurableMessageCodec.toolDetails({ toolCallId: call.id, toolName: call.name, isError: outcome.isError, diagnostics: outcome.diagnostics, truncated: outcome.truncated, trace: outcome.trace });
    return { content, isError: outcome.isError, details, ...outcome.terminate ? { control: { terminate: true } } : {} };
  }

  private async calls(binding: Binding, params: JSONObject) {
    const generation = binding.generation;
    if (generation.kind === "generated") return generation.calls;
    const entryID = params.assistantEntryID;
    if (typeof entryID !== "number" || !Number.isSafeInteger(entryID) || entryID < 0) throw new Error("Missing authoritative Pi tool generation");
    if (generation.kind === "recovering") {
      if (generation.assistantEntryID !== entryID) throw new Error("Overlapping Pi tool generation recovery");
      return generation.task;
    }
    const task = (async () => {
      const tools = params.tools;
      if (!Array.isArray(tools) || !tools.some(tool => (tool as Tool)?.name === params.name)) throw new Error("Missing authoritative Pi assistant, context, or positional tool set");
      const calls = DurableMessageCodec.toolCalls(params.assistant);
      if (new Set(calls.map(call => call.id)).size !== calls.length) throw new Error("Recovered native tool does not match its actual Pi assistant");
      const stored = params.toolCall as ToolCall | undefined;
      if (!stored || stored.id !== params.callID || !calls.some(call => call.id === stored.id && call.name === stored.name)) throw new Error("Recovered native tool does not match its actual Pi assistant");
      Log.agent.info(`PiDurable native tool generation restored assistantEntry=${entryID}`);
      return new Map(calls.map(call => [call.id, call as ToolCall]));
    })();
    binding.generation = { kind: "recovering", assistantEntryID: entryID, task };
    const calls = await task.catch(error => { binding.generation = { kind: "idle" }; throw error; });
    if (binding.generation.kind === "recovering" && binding.generation.task === task) binding.generation = { kind: "generated", calls };
    return calls;
  }

  private receive(binding: Binding, events: unknown) {
    const list = Array.isArray(events) ? events as JSONObject[] : [];
    for (const event of list) {
      if (event.type === "turn_start") binding.assistant = undefined;
      if (event.type === "message_end") {
        const message = ((event.entry as JSONObject | undefined)?.model as JSONObject[] | undefined)?.[0];
        if (message?.role === "assistant") binding.assistant = message as unknown as AssistantMessage;
      }
      if (event.type === "turn_end") binding.generation = { kind: "idle" };
    }
    binding.configuration.events(list);
    return null;
  }
}
