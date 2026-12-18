import { randomUUID } from "node:crypto";
import type { Skills } from "../Skills/Skills";
import { SkillsMount, type SkillSession } from "../Skills/SkillsMount";
import { executeGuidance, failureReceipt, outputTruncation } from "@openox/agent";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { AppFiles } from "../Files/AppFiles";
import { redactSecrets } from "../Credentials/SecretAttempt";
import { ConversationFiles, type FolderGrant } from "../Files/FileSystemFunctions";
import type { Services } from "../Services/ServiceManager";
import { TransientAttachments, WebExecutionLimits } from "../Services/Web/WebFunctions";
import { OxFunctionBridge, type ConversationReference, type OxFunctionCall, type OxFunctionHandlers, type TransientAttachment } from "../VM/OxFunctionBridge";
import { OxFunctionCatalog, jsonString } from "../VM/OxFunctionCatalog";
import { OxFunctionError, profileRequired } from "../VM/OxFunctionError";
import { VirtualMachine, VirtualMachineError, durableProfile, type DurableProfile, type DurableSession, type VirtualMachineLog, type VirtualMachineOutput } from "../VM/VirtualMachine";
import { BackgroundExecutionBridge, BackgroundLimits, backgroundOutcome, type BackgroundOutcome, type BackgroundRun } from "./BackgroundExecutions";
import { InvocationTrace, type RecordedTrace } from "./InvocationPreview";
import { JavaScriptOutputLimits, JavaScriptOutputStore } from "./JavaScriptOutputStore";

type TextContent = { type: "text"; text: string };
type ImageContent = { type: "image"; data: string; mimeType: string };

export type ExecuteCall = {
  conversation: string;
  profile: DurableProfile;
  reference: ConversationReference;
  callID: string;
  signal: AbortSignal;
  temporary: boolean;
};
export type ExecuteArguments = { purpose: string; source: string; background?: unknown; delayMs?: unknown };
export type ExecuteResult = { content: (TextContent | ImageContent)[]; isError: boolean; diagnostics: unknown; truncated: boolean; trace?: RecordedTrace; transientAttachments?: TransientAttachment[] };
export type ExecuteSchema = { name: "execute"; description: string; parameters: object };
export type ExecutorContext = { conversation: string; session: DurableSession; reference: ConversationReference; temporary: boolean; traced: (callID: string, trace: () => RecordedTrace) => void };
export type Executor = (call: { id: string; name: string; arguments: unknown }, signal: AbortSignal) => Promise<ExecuteResult>;

const executeParameters = {
  type: "object",
  properties: {
    purpose: { type: "string", description: "Short (<10 words) description of this execution.", minLength: 1, maxLength: 80 },
    source: { type: "string", description: "JavaScript snippet body. Use `await`; emit text with `console.log` or `return`, and images with `await image(block)`.", minLength: 1, maxLength: 100_000 },
    background: { type: "boolean", description: "Run in the background instead of waiting; returns a job ID and reports back in a later turn." },
    delayMs: { type: "integer", description: "With background, milliseconds to wait before the run starts.", minimum: 0, maximum: BackgroundLimits.maxDelayMs },
  },
  required: ["purpose", "source"],
  additionalProperties: false,
};

const fragmentNatives: Record<string, string | null> = {
  "ox.fs.ls": "ox.fs.list", "ox.fs.find": "ox.fs.glob", "ox.skill.run": "ox.fs.read", "ox.provider.schema": null,
};

type ExecutionMode = { kind: "foreground" } | { kind: "background"; delayMs: number } | { kind: "invalid"; message: string };

function executionMode({ background, delayMs }: ExecuteArguments): ExecutionMode {
  if (background !== true) return delayMs === undefined || delayMs === null || delayMs === 0 ? { kind: "foreground" } : { kind: "invalid", message: "delayMs requires background: true" };
  if (delayMs === undefined || delayMs === null) return { kind: "background", delayMs: 0 };
  return typeof delayMs === "number" && Number.isSafeInteger(delayMs) && delayMs >= 0 && delayMs <= BackgroundLimits.maxDelayMs
    ? { kind: "background", delayMs } : { kind: "invalid", message: `delayMs must be an integer from 0 to ${BackgroundLimits.maxDelayMs}` };
}

const textResult = (text: string, isError: boolean): ExecuteResult => ({ content: [{ type: "text", text }], isError, diagnostics: null, truncated: false });

function logText(text: string, limit: number) {
  const line = text.replace(/\s+/g, " ");
  return line.length > limit ? line.slice(0, limit) + "…" : line;
}

export class ConversationTool {
  readonly schema: ExecuteSchema;
  readonly functionNames: string[];
  private readonly bridge: OxFunctionBridge;
  private readonly virtualMachine: VirtualMachine;
  private readonly outputs = new Map<string, JavaScriptOutputStore>();
  private readonly skillSessions = new Map<string, SkillSession>();

  constructor(private readonly options: { handlers: OxFunctionHandlers; services: Services; grants: () => readonly FolderGrant[];
    attached: (conversation: string) => Promise<ReadonlySet<string>>; profileOnly?: ReadonlySet<string>; appFiles?: (call: ExecuteCall) => AppFiles | undefined; skills: Skills; virtualMachine?: VirtualMachine;
    schedule: (conversation: string, job: { purpose: string; source: string; delayMs: number }) => Promise<string> }) {
    this.bridge = new OxFunctionBridge(options.handlers);
    this.virtualMachine = options.virtualMachine ?? new VirtualMachine();
    const available = (name: string) => {
      const native = Object.hasOwn(fragmentNatives, name) ? fragmentNatives[name] : name;
      return native === null || native === undefined || this.bridge.has(native);
    };
    this.functionNames = OxFunctionCatalog.names.filter(available);
    const unavailable = new Set(OxFunctionCatalog.names.filter(name => !available(name)));
    this.schema = {
      name: "execute",
      description: executeGuidance({
        catalog: OxFunctionCatalog.descriptions(unavailable),
        timeoutSeconds: VirtualMachine.defaultTimeout,
        maxOutputTokens: JavaScriptOutputLimits.maxOutputTokens,
        maxFetches: WebExecutionLimits.maxFetches,
        maxTransientAttachments: WebExecutionLimits.maxTransientAttachments,
        canCancelLoops: true,
        canRunInBackground: true,
      }),
      parameters: executeParameters,
    };
  }

  executor(context: ExecutorContext): Executor {
    const profile = durableProfile(context.session);
    return async (toolCall, signal) => {
      if (toolCall.name !== this.schema.name) {
        return textResult(`Unknown tool: ${toolCall.name}`, true);
      }
      const args = toolCall.arguments && typeof toolCall.arguments === "object" ? toolCall.arguments as ExecuteArguments : { purpose: "", source: "" };
      const trace = new InvocationTrace(() => context.traced(toolCall.id, () => trace.trace));
      return this.execute({ conversation: context.conversation, profile, reference: context.reference, callID: toolCall.id, signal, temporary: context.temporary }, args, trace);
    };
  }

  async release(conversation: string) {
    const store = this.outputs.get(conversation);
    this.outputs.delete(conversation);
    this.skillSessions.delete(conversation);
    await store?.close();
  }

  private skillSession(conversation: string) {
    const session = this.skillSessions.get(conversation) ?? new Map();
    this.skillSessions.set(conversation, session);
    return session;
  }

  async execute(call: ExecuteCall, args: ExecuteArguments, trace: InvocationTrace): Promise<ExecuteResult> {
    const source = args?.source;
    if (typeof source !== "string") {
      Log.session.warning(`tool.execute rejected: missing 'source' (id=${call.callID})`);
      return textResult("missing 'source'", true);
    }
    const purpose = typeof args.purpose === "string" ? args.purpose : "";
    const mode = executionMode(args);
    if (mode.kind === "invalid") return textResult(mode.message, true);
    Log.session.info(`tool.execute id=${call.callID} mode=${mode.kind}${mode.kind === "background" ? ` delayMs=${mode.delayMs}` : ""} purpose=${logText(purpose, 80)} source=${logText(source, 4_096)}`);
    if (mode.kind === "background") return this.schedule(call.conversation, { purpose, source, delayMs: mode.delayMs });
    const { store, attachments, secrets, bridge } = this.environment(call, trace);
    let logs: VirtualMachineLog[] = [];
    let returned: string | undefined;
    let failure: string | undefined;
    const started = performance.now();
    try {
      const output = await this.virtualMachine.run(source, bridge, {
        signal: call.signal,
        imageOutput: image => attachments.append({ kind: "image", mimeType: image.mimeType, displayName: "image", data: image.data }),
      });
      logs = output.logs;
      returned = output.value === undefined ? undefined : typeof output.value === "string" ? output.value : jsonString(output.value, "null");
    } catch (error) {
      if (call.signal.aborted) throw error;
      logs = error instanceof VirtualMachineError ? error.logs : [];
      failure = errorText(error);
    }
    if (secrets.length) {
      const hide = (text: string) => redactSecrets(text, secrets) as string;
      logs = logs.map(log => ({ ...log, message: hide(log.message) }));
      returned = returned === undefined ? undefined : hide(returned);
      failure = failure === undefined ? undefined : hide(failure);
    }
    const wallTime = (performance.now() - started) / 1000;
    const receipt = () => failureReceipt({ invocations: trace.entries, omittedCalls: trace.omittedCalls });
    if (failure !== undefined && trace.entries.length) failure = `${failure}\n\n${receipt()}`;
    let output: { text: string; truncated: boolean };
    try {
      output = await this.modelOutput(logs, returned, failure, wallTime, store);
    } catch (error) {
      failure = errorText(error);
      output = { text: `[error] ${failure}\n\n${receipt()}`, truncated: true };
    }
    const diagnostics = output.truncated ? null : [...logs, ...returned === undefined ? [] : [{ level: "log", message: returned }]]
      .map(log => ({ level: log.level, text: log.message })).concat(failure === undefined ? [] : [{ level: "error", text: failure }]);
    Log.session.info(`tool.output maxOutputTokens=${JavaScriptOutputLimits.maxOutputTokens} outputBytes=${Buffer.byteLength(output.text)} truncated=${output.truncated}`);
    const images = attachments.attachments.filter(attachment => attachment.kind === "image");
    const transient = attachments.attachments.filter(attachment => attachment.kind !== "image");
    return {
      content: [{ type: "text", text: output.text }, ...images.map(image => ({ type: "image" as const, data: Buffer.from(image.data).toString("base64"), mimeType: image.mimeType }))],
      isError: failure !== undefined,
      diagnostics,
      truncated: output.truncated,
      trace: trace.finish(),
      ...transient.length ? { transientAttachments: transient } : {},
    };
  }

  async runSnippet(context: Omit<ExecutorContext, "traced">, source: string, signal: AbortSignal): Promise<VirtualMachineOutput> {
    const { conversation, reference, temporary } = context;
    const trace = new InvocationTrace(() => {});
    const { attachments, secrets, bridge } = this.environment({ conversation, profile: durableProfile(context.session), reference, callID: randomUUID(), signal, temporary }, trace);
    const hide = <T>(value: T) => secrets.length ? redactSecrets(value, secrets) as T : value;
    const hideLogs = (logs: VirtualMachineLog[]) => logs.map(log => ({ ...log, message: hide(log.message) }));
    Log.session.info(`ConversationTool.runSnippet conversation=${conversation} sourceBytes=${Buffer.byteLength(source)}`);
    try {
      const { value, logs } = await this.virtualMachine.run(source, bridge, { signal,
        imageOutput: image => attachments.append({ kind: "image", mimeType: image.mimeType, displayName: "image", data: image.data }) });
      return { value: hide(value), logs: hideLogs(logs) };
    } catch (error) {
      if (signal.aborted || !(error instanceof VirtualMachineError)) throw error;
      const failure = error.failure.kind === "js" ? { kind: "js" as const } : error.failure;
      throw new VirtualMachineError(failure, hide(error.message), hideLogs(error.logs));
    } finally { trace.finish(); }
  }

  private environment(call: ExecuteCall, trace: InvocationTrace) {
    const store = this.outputStore(call.conversation);
    const attachments = new TransientAttachments();
    const secrets: string[] = [];
    const files = new ConversationFiles({ outputs: store, profile: call.profile, profileID: call.reference.profileID, services: this.options.services, grants: this.options.grants,
      attached: () => this.options.attached(call.conversation), app: this.options.appFiles?.(call),
      skills: new SkillsMount(this.options.skills, this.skillSession(call.conversation)) });
    const base = { conversation: call.conversation, profile: call.profile, reference: call.reference, temporary: call.temporary, callID: call.callID, files,
      appendTransientAttachment: (attachment: TransientAttachment) => attachments.append(attachment),
      redact: (values: readonly string[]) => { const hidden = values.filter(value => value.length >= 4); secrets.push(...hidden); trace.redact(hidden); } };
    const bridge = (name: string, options: unknown, signal: AbortSignal) => {
      const functionCall: OxFunctionCall = { ...base, signal };
      if (call.temporary && this.options.profileOnly?.has(name)) {
        const refusal = profileRequired(name);
        trace.begin(name, options).fail(refusal);
        return Promise.reject(refusal);
      }
      return this.bridge.call(name, options, functionCall, trace);
    };
    return { store, attachments, secrets, bridge };
  }

  private async schedule(conversation: string, job: { purpose: string; source: string; delayMs: number }) {
    try {
      const id = await this.options.schedule(conversation, job);
      return textResult(`Background execution ${id} scheduled. Its outcome arrives in a later turn of this conversation; do not wait or poll for it.`, false);
    } catch (error) {
      const { message, recovery } = OxFunctionError.from(error);
      return textResult(`${message}\n${recovery}`, true);
    }
  }

  async runInBackground(context: Omit<ExecutorContext, "traced">, job: BackgroundRun, signal: AbortSignal): Promise<BackgroundOutcome> {
    const { conversation, reference, temporary } = context;
    const { services, grants, attached, skills } = this.options;
    const profile = durableProfile(context.session);
    const outputs = new JavaScriptOutputStore();
    const files = new ConversationFiles({ outputs, profile, profileID: reference.profileID, services, grants, attached: () => attached(conversation), skills: new SkillsMount(skills, new Map()) });
    const bridge = new BackgroundExecutionBridge(this.options.handlers, services, { conversation, profile, reference, temporary, callID: job.jobID, files,
      appendTransientAttachment: () => { throw new Error("Attachments are unavailable in background executions."); }, redact: () => {} });
    const started = performance.now();
    Log.session.info(`BackgroundExecution.start conversation=${conversation} job=${job.jobID} purpose=${logText(job.purpose, 80)} sourceBytes=${Buffer.byteLength(job.source)}`);
    let outcome: BackgroundOutcome;
    try {
      const { logs, value } = await this.virtualMachine.run(job.source, (name, options, signal) => bridge.call(name, options, signal), { timeout: BackgroundLimits.maxRunSeconds, signal });
      outcome = backgroundOutcome(logs, value === undefined ? undefined : typeof value === "string" ? value : jsonString(value, "null"));
    } catch (error) {
      if (signal.aborted) throw error;
      outcome = backgroundOutcome(error instanceof VirtualMachineError ? error.logs : [], undefined, errorText(error));
    } finally { await outputs.close(); }
    Log.session.info(`BackgroundExecution.end conversation=${conversation} job=${job.jobID} outcome=${outcome.status} ms=${Math.round(performance.now() - started)} outputBytes=${Buffer.byteLength(outcome.output)} truncated=${outcome.truncated}`);
    return outcome;
  }

  private outputStore(conversation: string) {
    let store = this.outputs.get(conversation);
    if (!store) {
      store = new JavaScriptOutputStore();
      this.outputs.set(conversation, store);
    }
    return store;
  }

  private async modelOutput(logs: VirtualMachineLog[], returned: string | undefined, error: string | undefined, wallTime: number, store: JavaScriptOutputStore) {
    const items = returned === undefined ? [] : [returned];
    if (logs.length) {
      const console = logs.map(log => log.level === "log" ? log.message : `[${log.level}] ${log.message}`);
      items.push(`<console_output>\n${console.join("\n")}\n</console_output>`);
    }
    if (error !== undefined) items.push(`Script error:\n${error}`);
    const output = items.join("\n");
    const header = `${error === undefined ? "Script completed" : "Script failed"}\nWall time ${wallTime.toFixed(1)} seconds\nOutput:\n`;
    const excerpt = JavaScriptOutputLimits.excerpt(output);
    if (!excerpt) return { text: header + output, truncated: false };
    let path: string | null = null;
    let saveError: string | null = null;
    try { path = await store.save(output); }
    catch (failure) {
      Log.session.error(`tool.output save failed outputBytes=${Buffer.byteLength(output)} error=${errorText(failure)}`);
      saveError = errorText(failure);
    }
    const omitted = output.length - excerpt.head.length - excerpt.tail.length;
    const text = outputTruncation({
      head: excerpt.head, tail: excerpt.tail,
      originalTokens: JavaScriptOutputLimits.tokens(output.length),
      totalLines: output.split("\n").length,
      truncatedTokens: JavaScriptOutputLimits.tokens(omitted),
      path, saveError,
    });
    return { text: header + text, truncated: true };
  }
}

