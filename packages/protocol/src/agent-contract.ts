import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { PUSH_TOKEN_PATTERN, PushEnvironment, PushKind } from "./push.ts";

export const AGENT_PROTOCOL_VERSION = 1;
export const AGENT_DEFAULT_PORT = 9878;
export const AGENT_TURN_BUSY = -32041;
export const AGENT_FILE_BYTES = 2 * 1024 * 1024 * 1024;
export const AGENT_FILE_CHUNK_BYTES = 4 * 1024 * 1024;
export const AGENT_FILE_READ_CHUNK_BYTES = 256 * 1024;
const AGENT_FILE_CHUNK_BASE64 = Math.ceil(AGENT_FILE_CHUNK_BYTES / 3) * 4;

const S = Type.String;
const B = Type.Boolean;
const I = Type.Integer;
const A = Type.Array;
const R = (name: string) => Type.Ref(name);
const optional = (schema: TSchema) => Type.Optional(schema);
const nullable = (schema: TSchema) => optional(Type.Union([schema, Type.Null()]));
const object = <P extends Record<string, TSchema>>(name: string, properties: P, options = {}) =>
  Type.Object(properties, { $id: name, additionalProperties: true, ...options });
const json = () => Type.Unknown();
const conversationId = () => S({ minLength: 1, maxLength: 200 });
const profileEndpoint = () => optional(S({ pattern: "^wss?://[^\\s]+$", maxLength: 2048, description: "Where the calling Profile accepts connections; the ox CLI in this conversation targets it by default." }));

export const AgentSchemas = {
  AgentEmptyRequest: object("AgentEmptyRequest", {}, { additionalProperties: false }),
  AgentEmptyResult: object("AgentEmptyResult", {}),
  AgentContext: object("AgentContext", {
    sections: Type.Record(S(), S(), { description: "Ox system prompt and per-turn sections keyed by section tag, applied with pi's section diffing." }),
  }),
  AgentTool: object("AgentTool", { name: S(), description: S(), parameters: json() }),
  AgentDescription: object("AgentDescription", {
    implementation: Type.Object({ name: S(), version: S() }),
    machine: S(),
    cwd: S({ description: "The folder a conversation started without a cwd runs in." }),
    protocols: Type.Record(S(), A(I({ minimum: 1 }))), methods: A(S()),
    scopedProfileTurns: optional(B({ description: "Supports observing without replacing context and pins Profile context and tools to the sender's active turn." })),
    scopedTurnStop: optional(B({ description: "Supports stopping a pinned Profile turn only when its message ID still matches." })),
  }),
  AgentModel: object("AgentModel", {
    provider: S(), id: S(), name: S(), reasoning: B(), contextWindow: optional(I()), maxTokens: optional(I()),
    thinkingLevels: optional(A(S(), { description: "Thinking levels this model supports, in pi's order; [\"off\"] when it has no reasoning." })),
  }),
  AgentModelsResult: object("AgentModelsResult", {
    models: A(R("AgentModel")), current: nullable(R("AgentModelRef")), thinkingLevel: nullable(S({ description: "pi's default thinking level for new conversations." })),
  }),
  AgentModelRef: object("AgentModelRef", { provider: S(), id: S() }),
  AgentConversationRow: object("AgentConversationRow", {
    id: conversationId(), title: S(), cwd: S(),
    state: Type.Union([Type.Literal("idle"), Type.Literal("running")]),
    origin: Type.Union([Type.Literal("terminal"), Type.Literal("ox")]), updatedAt: S(),
  }),
  AgentConversationsResult: object("AgentConversationsResult", { conversations: A(R("AgentConversationRow")) }),
  AgentNewRequest: object("AgentNewRequest", {
    cwd: nullable(S({ minLength: 1, maxLength: 4096, description: "Any folder on the agent's machine; relative paths and ~ resolve against the agent's cwd." })), model: nullable(R("AgentModelRef")), thinkingLevel: nullable(S()), context: R("AgentContext"), tools: A(R("AgentTool")),
    profileEndpoint: profileEndpoint(),
  }),
  AgentNewResult: object("AgentNewResult", {
    id: conversationId(), model: nullable(R("AgentModelRef")), cwd: optional(S({ description: "The conversation's working folder on the agent's machine." })),
  }),
  AgentOpenRequest: object("AgentOpenRequest", {
    id: conversationId(), context: R("AgentContext"), tools: A(R("AgentTool")), profileEndpoint: profileEndpoint(),
    since: optional(I({ minimum: 0, description: "Replay buffered conversations.event notifications with seq greater than this before live events." })),
    runningToolCalls: optional(A(S(), { description: "tools.call request ids this client is still running for the conversation; the agent fails its other outstanding calls as lost." })),
    omitMessages: optional(B({ description: "Leave messages empty; for a client that already holds the transcript." })),
    observe: optional(B({ description: "Open or reattach without replacing the running conversation's context or tool catalog." })),
    pendingMessageId: optional(S({ minLength: 1, maxLength: 200, description: "messageId of a conversations.send this client has not seen answered; the result reports whether it arrived." })),
  }),
  AgentOpenResult: object("AgentOpenResult", {
    messages: A(json(), { description: "pi-ai messages from the latest user message on, with images as [image] text and without tool details; empty while running, or when since was given and replay is complete." }),
    state: Type.Union([Type.Literal("idle"), Type.Literal("running")]), model: nullable(R("AgentModelRef")),
    thinkingLevel: nullable(S()), title: nullable(S()), seq: I({ minimum: 0, description: "Latest event seq for this conversation." }),
    replay: optional(Type.Union([Type.Literal("complete"), Type.Literal("gap")], { description: "Whether every event after since was still buffered." })),
    delivered: optional(B({ description: "Whether the send named by pendingMessageId reached this agent; absent when none was named." })),
    repositories: optional(A(Type.Object({ root: S(), name: S(), remote: optional(S()), summary: optional(Type.Object({
      branch: Type.Union([S(), Type.Null()]), ahead: I({ minimum: 0 }), behind: I({ minimum: 0 }), changes: I({ minimum: 0 }), checkedAt: S(),
    })) }), { description: "Git repositories already observed in this Agent conversation." })),
  }),
  AgentConversationRequest: object("AgentConversationRequest", { id: conversationId() }),
  AgentStopRequest: object("AgentStopRequest", { id: conversationId(), expectedMessageId: optional(conversationId()) }),
  AgentForkRequest: object("AgentForkRequest", {
    id: conversationId(),
    through: I({ minimum: 0, description: "Timestamp (ms) of the last assistant message to keep; the fork keeps the conversation's current branch up to the next user message." }),
  }),
  AgentForkResult: object("AgentForkResult", {
    id: conversationId(), cwd: S({ description: "The fork's working folder, the same as the source's." }),
  }),
  AgentContextLayout: object("AgentContextLayout", {
    categories: A(Type.Object({
      id: S({ description: "system, tools, user, assistant, thinking, toolResults, attachments, or summary." }),
      tokens: I({ minimum: 0, description: "Estimated tokens: characters / 4, images 1200." }),
      parts: optional(A(Type.Object({ label: S(), tokens: I({ minimum: 0 }) }), { maxItems: 8 })),
    })),
  }, { description: "Estimated split of the last model request's context; empty until the conversation's first model call in this process." }),
  AgentSendRequest: object("AgentSendRequest", {
    id: conversationId(), text: S(), images: optional(A(Type.Object({ data: S(), mimeType: S() }))),
    delivery: optional(Type.Union([Type.Literal("prompt"), Type.Literal("steer"), Type.Literal("followUp")])),
    steerId: optional(S({ description: "Client id for a steer so conversations.unsteer can withdraw it before pi reads it." })),
    messageId: optional(S({ minLength: 1, maxLength: 200, description: "Client id for a prompt or follow-up; sending the same id again returns the first delivery's result instead of delivering twice." })),
    context: optional(R("AgentContext")),
    tools: optional(A(R("AgentTool"), { description: "Apply this tool catalog with the submitted turn." })),
    requireIdle: optional(B({ description: "Reject instead of queuing behind an active turn." })),
  }),
  AgentSendResult: object("AgentSendResult", { disposition: S() }),
  AgentUnsteerRequest: object("AgentUnsteerRequest", {
    id: conversationId(), steerIds: A(S(), { description: "Steers this client wants back; other queued steers stay queued in order." }),
  }),
  AgentUnsteerResult: object("AgentUnsteerResult", {
    withdrawn: A(S(), { description: "Requested steers pi will not read. Missing ids were already read, or returned when the run ended." }),
  }),
  AgentFileWriteRequest: object("AgentFileWriteRequest", {
    id: conversationId(), name: S({ minLength: 1, maxLength: 240, description: "Plain file name; the file lands in the conversation's attachment folder on the agent's machine." }),
    size: I({ minimum: 0, maximum: AGENT_FILE_BYTES, description: "Total bytes of the file." }),
    offset: I({ minimum: 0, description: "Byte offset of this chunk; 0 starts a new upload." }),
    data: S({ maxLength: AGENT_FILE_CHUNK_BASE64, description: "Base64 chunk." }),
  }),
  AgentFileWriteResult: object("AgentFileWriteResult", {
    path: optional(S({ description: "Absolute path on the agent's machine, set once the last chunk is written." })),
  }),
  AgentFileReadRequest: object("AgentFileReadRequest", {
    id: conversationId(), path: S({ minLength: 1, maxLength: 4096, description: "Path an assistant message in this conversation linked to." }),
    offset: I({ minimum: 0, description: "Byte offset to read from; 0 starts a new download." }),
  }),
  AgentFileReadResult: object("AgentFileReadResult", {
    size: I({ minimum: 0, maximum: AGENT_FILE_BYTES, description: "Total bytes of the file." }),
    modifiedMs: I({ minimum: 0, description: "File modification time; changes between chunks restart the download." }),
    revision: optional(S({ minLength: 64, maxLength: 64, pattern: "^[a-f0-9]{64}$", description: "Opaque file revision; changes between chunks restart the download." })),
    data: S({ maxLength: AGENT_FILE_CHUNK_BASE64, description: "Base64 chunk starting at offset." }),
  }),
  AgentRepositoryStatusRequest: object("AgentRepositoryStatusRequest", {
    id: conversationId(), root: S({ minLength: 1, maxLength: 4096, description: "Repository root a git_repository event in this conversation reported." }),
  }),
  AgentRepositoryStatusResult: object("AgentRepositoryStatusResult", {
    branch: Type.Union([S(), Type.Null()], { description: "Current branch; null when HEAD is detached." }),
    upstream: Type.Union([S(), Type.Null()]), ahead: I({ minimum: 0 }), behind: I({ minimum: 0 }),
    changes: I({ minimum: 0, description: "Changed and untracked paths, including any beyond files." }),
    commits: A(Type.Object({ sha: S(), subject: S(), date: optional(S({ description: "Author date, ISO 8601." })) }), { description: "Commits not on the upstream, newest first, at most 20." }),
    files: A(Type.Object({ path: S(), status: S(), added: Type.Union([I(), Type.Null()]), deleted: Type.Union([I(), Type.Null()]) }), { description: "At most 200 changed paths." }),
    truncated: B(), checkedAt: S(),
    branches: A(S(), { description: "Local branch names, at most 100." }),
  }),
  AgentRepositoryDiffRequest: object("AgentRepositoryDiffRequest", {
    id: conversationId(), root: S({ minLength: 1, maxLength: 4096 }),
    path: S({ minLength: 1, maxLength: 4096, description: "A changed path relative to root, as listed in repositories.status files or repositories.commit files." }),
    commit: optional(S({ minLength: 1, maxLength: 64, description: "A sha from repositories.status commits; diffs the path within that commit instead of pending changes." })),
  }),
  AgentRepositoryDiffResult: object("AgentRepositoryDiffResult", {
    diff: S({ description: "Unified diff against HEAD; untracked files diff against an empty file. At most 64 KiB." }),
    binary: B(), truncated: B(),
  }),
  AgentRepositoryCommitRequest: object("AgentRepositoryCommitRequest", {
    id: conversationId(), root: S({ minLength: 1, maxLength: 4096 }),
    sha: S({ minLength: 1, maxLength: 64, description: "A sha from repositories.status commits." }),
  }),
  AgentRepositoryCommitResult: object("AgentRepositoryCommitResult", {
    body: S({ maxLength: 8192, description: "Commit message after the subject, trimmed; empty when the commit has none." }),
    files: A(Type.Object({ path: S(), status: S(), added: Type.Union([I(), Type.Null()]), deleted: Type.Union([I(), Type.Null()]) }), { description: "Paths the commit changed against its first parent, at most 200." }),
    truncated: B(),
  }),
  AgentRepositorySwitchRequest: object("AgentRepositorySwitchRequest", {
    id: conversationId(), root: S({ minLength: 1, maxLength: 4096 }), branch: S({ minLength: 1, maxLength: 255, description: "An existing local branch." }),
  }),
  AgentRespondRequest: object("AgentRespondRequest", {
    id: conversationId(), promptId: S(), value: optional(S()), confirmed: optional(B()), cancelled: optional(B()),
  }),
  AgentSetModelRequest: object("AgentSetModelRequest", { id: conversationId(), provider: S(), model: S() }),
  AgentSetThinkingRequest: object("AgentSetThinkingRequest", { id: conversationId(), level: S() }),
  AgentRenameRequest: object("AgentRenameRequest", { id: conversationId(), title: S({ maxLength: 1024 }) }),
  AgentEventNotification: object("AgentEventNotification", {
    id: conversationId(), seq: I({ minimum: 1 }), event: json(),
  }, { description: "One pi RPC session event (agent_start, agent_settled, turn_*, message_*, tool_execution_*, compaction_*, queue_update, ...), unchanged." }),
  AgentPromptNotification: object("AgentPromptNotification", {
    id: conversationId(), promptId: S(),
    method: Type.Union([Type.Literal("confirm"), Type.Literal("select"), Type.Literal("input"), Type.Literal("editor")]),
    title: S(), message: optional(S()), options: optional(A(S())), placeholder: optional(S()), prefill: optional(S()),
    toolCallId: optional(S()), timeout: optional(I()),
  }),
  AgentChangedNotification: object("AgentChangedNotification", {
    id: conversationId(), state: Type.Union([Type.Literal("idle"), Type.Literal("running"), Type.Literal("exited")]),
    title: nullable(S()), error: optional(S()),
  }),
  AgentToolCallRequest: object("AgentToolCallRequest", { id: conversationId(), toolCallId: S(), name: S(), args: json() }),
  AgentToolCallResult: object("AgentToolCallResult", {
    content: A(json(), { description: "pi-ai tool result content blocks: {type:text,text} or {type:image,data,mimeType}." }),
    isError: B(),
  }),
  AgentToolProgressNotification: object("AgentToolProgressNotification", { id: conversationId(), toolCallId: S(), message: S() }),
  AgentPushRegistration: object("AgentPushRegistration", {
    token: S({ pattern: PUSH_TOKEN_PATTERN, description: "APNs device token, lowercase hex." }),
    environment: PushEnvironment,
    key: S({ minLength: 44, maxLength: 44, description: "Base64 AES-256-GCM key; the device decrypts notification text with it." }),
    kinds: A(PushKind),
  }, { description: "Push a notification to this device when a conversation changes while no Ox app is subscribed to it." }),
  AgentPushUnregistration: object("AgentPushUnregistration", { token: S() }),
};

type AgentSchemaName = keyof typeof AgentSchemas;
const method = (params: AgentSchemaName, result: AgentSchemaName) => ({ params, result });
const notification = (params: AgentSchemaName) => ({ params });

export const AgentMethods = {
  "agent.describe": method("AgentEmptyRequest", "AgentDescription"),
  "models.list": method("AgentEmptyRequest", "AgentModelsResult"),
  "conversations.list": method("AgentEmptyRequest", "AgentConversationsResult"),
  "conversations.new": method("AgentNewRequest", "AgentNewResult"),
  "conversations.open": method("AgentOpenRequest", "AgentOpenResult"),
  "conversations.close": method("AgentConversationRequest", "AgentEmptyResult"),
  "conversations.send": method("AgentSendRequest", "AgentSendResult"),
  "conversations.unsteer": method("AgentUnsteerRequest", "AgentUnsteerResult"),
  "conversations.stop": method("AgentStopRequest", "AgentEmptyResult"),
  "conversations.respond": method("AgentRespondRequest", "AgentEmptyResult"),
  "conversations.setModel": method("AgentSetModelRequest", "AgentEmptyResult"),
  "conversations.setThinking": method("AgentSetThinkingRequest", "AgentEmptyResult"),
  "conversations.compact": method("AgentConversationRequest", "AgentEmptyResult"),
  "conversations.rename": method("AgentRenameRequest", "AgentEmptyResult"),
  "conversations.fork": method("AgentForkRequest", "AgentForkResult"),
  "conversations.context": method("AgentConversationRequest", "AgentContextLayout"),
  "files.write": method("AgentFileWriteRequest", "AgentFileWriteResult"),
  "files.read": method("AgentFileReadRequest", "AgentFileReadResult"),
  "repositories.status": method("AgentRepositoryStatusRequest", "AgentRepositoryStatusResult"),
  "repositories.diff": method("AgentRepositoryDiffRequest", "AgentRepositoryDiffResult"),
  "repositories.commit": method("AgentRepositoryCommitRequest", "AgentRepositoryCommitResult"),
  "repositories.switch": method("AgentRepositorySwitchRequest", "AgentRepositoryStatusResult"),
  "notifications.register": method("AgentPushRegistration", "AgentEmptyResult"),
  "notifications.unregister": method("AgentPushUnregistration", "AgentEmptyResult"),
} as const;

export const AgentNotifications = {
  "conversations.event": notification("AgentEventNotification"),
  "conversations.prompt": notification("AgentPromptNotification"),
  "conversations.changed": notification("AgentChangedNotification"),
  "tools.progress": notification("AgentToolProgressNotification"),
} as const;

export const AgentProfileRequests = {
  "tools.call": method("AgentToolCallRequest", "AgentToolCallResult"),
} as const;

export const AgentRequiredMethods = [
  "agent.describe", "conversations.list", "conversations.new", "conversations.open", "conversations.send",
  "conversations.stop", "conversations.respond",
] as const satisfies readonly (keyof typeof AgentMethods)[];

export type AgentMethodName = keyof typeof AgentMethods;
export type AgentContext = Static<typeof AgentSchemas.AgentContext>;
export type AgentContextLayout = Static<typeof AgentSchemas.AgentContextLayout>;
export type AgentTool = Static<typeof AgentSchemas.AgentTool>;
export type AgentDescription = Static<typeof AgentSchemas.AgentDescription>;
export type AgentModel = Static<typeof AgentSchemas.AgentModel>;
export type AgentModelRef = Static<typeof AgentSchemas.AgentModelRef>;
export type AgentConversationRow = Static<typeof AgentSchemas.AgentConversationRow>;
export type AgentNewRequest = Static<typeof AgentSchemas.AgentNewRequest>;
export type AgentNewResult = Static<typeof AgentSchemas.AgentNewResult>;
export type AgentOpenRequest = Static<typeof AgentSchemas.AgentOpenRequest>;
export type AgentOpenResult = Static<typeof AgentSchemas.AgentOpenResult>;
export type AgentForkRequest = Static<typeof AgentSchemas.AgentForkRequest>;
export type AgentSendRequest = Static<typeof AgentSchemas.AgentSendRequest>;
export type AgentFileWriteRequest = Static<typeof AgentSchemas.AgentFileWriteRequest>;
export type AgentFileReadRequest = Static<typeof AgentSchemas.AgentFileReadRequest>;
export type AgentFileReadResult = Static<typeof AgentSchemas.AgentFileReadResult>;
export type AgentRepositoryStatusRequest = Static<typeof AgentSchemas.AgentRepositoryStatusRequest>;
export type AgentRepositoryStatusResult = Static<typeof AgentSchemas.AgentRepositoryStatusResult>;
export type AgentRepositoryDiffRequest = Static<typeof AgentSchemas.AgentRepositoryDiffRequest>;
export type AgentRepositoryDiffResult = Static<typeof AgentSchemas.AgentRepositoryDiffResult>;
export type AgentRepositoryCommitRequest = Static<typeof AgentSchemas.AgentRepositoryCommitRequest>;
export type AgentRepositorySwitchRequest = Static<typeof AgentSchemas.AgentRepositorySwitchRequest>;

export function isAgentRepositoryStatus(value: unknown): value is AgentRepositoryStatusResult {
  return Value.Check(AgentSchemas.AgentRepositoryStatusResult, value) && value.files.length <= 200 &&
    value.commits.length <= 20 && value.branches.length <= 100;
}

export function isAgentRepositoryDiff(value: unknown): value is AgentRepositoryDiffResult {
  return Value.Check(AgentSchemas.AgentRepositoryDiffResult, value) && value.diff.length <= 65536;
}

export type AgentRespondRequest = Static<typeof AgentSchemas.AgentRespondRequest>;
export type AgentPromptNotification = Static<typeof AgentSchemas.AgentPromptNotification>;
export type AgentChangedNotification = Static<typeof AgentSchemas.AgentChangedNotification>;
export type AgentToolCallRequest = Static<typeof AgentSchemas.AgentToolCallRequest>;
export type AgentToolCallResult = Static<typeof AgentSchemas.AgentToolCallResult>;
export type AgentPushRegistration = Static<typeof AgentSchemas.AgentPushRegistration>;
