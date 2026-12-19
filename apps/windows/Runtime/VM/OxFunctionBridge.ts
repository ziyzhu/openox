import { Log, errorText } from "../../Diagnostics/Logging";
import type { SecretScope } from "../Credentials/SecretInputs";
import type { Services } from "../Services/ServiceManager";
import type { RemoteMCPFile } from "../Services/MCP/RemoteMCPAttachments";
import type { PresentHandoff } from "../Services/Web/BrowserSession";
import type { FollowIntent, UserForm } from "../../Windows/Shared/contracts";
import type { Service as ServiceView } from "../../Windows/Shared/contracts";
import { OxFunctionError } from "./OxFunctionError";
import type { DurableProfile } from "./VirtualMachine";
import type { ConversationFiles } from "../Files/FileSystemFunctions";
import type { InvocationTrace } from "../Conversations/InvocationPreview";

export type ConversationReference = { profileID: string; conversationID: number };
export type TransientAttachment = { kind: "image" | "pdf" | "text" | "file"; mimeType: string; displayName: string; data: Uint8Array; reference?: string };

export type OxFunctionCall = {
  readonly conversation: string;
  readonly profile: DurableProfile;
  readonly reference: ConversationReference;
  readonly temporary: boolean;
  readonly callID: string;
  readonly signal: AbortSignal;
  readonly files: ConversationFiles;
  appendTransientAttachment(attachment: TransientAttachment): void;
  redact(values: readonly string[]): void;
};

export type OxFunctionHandler = (options: Record<string, unknown>, call: OxFunctionCall) => Promise<unknown>;
export type OxFunctionHandlers = Readonly<Record<string, OxFunctionHandler>>;

export type OxFunctionHost = {
  readonly services: Services;
  approveBuiltIn(action: string, call: OxFunctionCall, purpose: string, args?: unknown): Promise<void>;
  confirm(call: OxFunctionCall, title: string, detail: string, args?: unknown, signal?: AbortSignal, always?: boolean): Promise<"always" | void>;
  attachService(call: OxFunctionCall, service: string, purpose: string): Promise<void>;
  detachService(call: OxFunctionCall, service: string, verify?: () => void): Promise<void>;
  attachedServices(call: OxFunctionCall): Promise<ReadonlySet<string>>;
  secretScope(call: OxFunctionCall): Promise<SecretScope>;
  handoff(call: OxFunctionCall, purpose: string, finish: Parameters<PresentHandoff>[0], page?: string): ReturnType<PresentHandoff>;
  receiveFiles(call: OxFunctionCall, files: RemoteMCPFile[]): Promise<void>;
  followUser(call: OxFunctionCall, intents: FollowIntent[]): Promise<void>;
  reportProgress(call: OxFunctionCall, message: string): Promise<void>;
  login(call: OxFunctionCall, service: ServiceView, connect: () => Promise<unknown>): Promise<void>;
  choose(call: OxFunctionCall, title: string, detail: string, choices: string[], custom?: boolean): Promise<string>;
  form<T>(call: OxFunctionCall, title: string, detail: string, form: UserForm, answer: (values: Record<string, string>, check: () => void) => Promise<T>): Promise<T>;
};

export class OxFunctionBridge {
  constructor(private readonly handlers: OxFunctionHandlers) {}

  has(name: string) { return Object.hasOwn(this.handlers, name); }

  async call(name: string, options: unknown, call: OxFunctionCall, trace: InvocationTrace) {
    const invocation = trace.begin(name, options);
    Log.agent.info(`Conversation.invocation appended id=${invocation.id} name=${name}`);
    try {
      const handler = this.has(name) ? this.handlers[name] : undefined;
      if (!handler) {
        throw new OxFunctionError("not_supported", `${name} is unavailable on Windows.`,
          "Use searchTools() to find an available function, or tell the user this capability is unavailable on this device.");
      }
      const fields = options && typeof options === "object" && !Array.isArray(options) ? options as Record<string, unknown> : {};
      call.signal.throwIfAborted();
      const value = await handler(fields, call);
      call.signal.throwIfAborted();
      invocation.succeed(value);
      return value;
    } catch (error) {
      invocation.fail(error);
      Log.agent.warning(`Conversation.invocation failed id=${invocation.id} name=${name} error=${errorText(error)}`);
      throw error;
    }
  }
}
