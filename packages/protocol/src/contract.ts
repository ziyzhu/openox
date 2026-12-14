import { Type, type Static, type TSchema } from "typebox";

export const RPC_VERSION = 5;
const S = Type.String;
const B = Type.Boolean;
const I = Type.Integer;
const A = Type.Array;
const R = (name: string) => Type.Ref(name);
const optional = (schema: TSchema) => Type.Optional(schema);
const nullable = (schema: TSchema) => optional(Type.Union([schema, Type.Null()]));
const object = <P extends Record<string, TSchema>>(name: string, properties: P, options = {}) =>
  Type.Object(properties, { $id: name, additionalProperties: true, ...options });
const swift = (schema: TSchema, name: string) => Object.assign(schema, { "x-swift-type": name });
const json = () => swift(Type.Unknown(), "JSONValue");
const data = () => swift(S({ contentEncoding: "base64" }), "Data");
const opaque = (name: string, description: string) => object(name, {}, { description });

export const Schemas = {
  EmptyRequest: object("EmptyRequest", {}, { additionalProperties: false }),
  DurableCommandParameters: object("DurableCommandParameters", { caseID: S(), action: S() }),
  DurableCommandResult: opaque("DurableCommandResult", "Experimental cache-only Pi Durable command result."),
  UpdateProfileRequest: object("UpdateProfileRequest", {
    name: nullable(S({ minLength: 1, maxLength: 100 })),
    memory: nullable(S({ maxLength: 524288 })), soul: nullable(S({ maxLength: 204800 })),
  }),
  FolderGrantRequest: object("FolderGrantRequest", { grantId: S({ minLength: 1, maxLength: 100 }) }),
  DownloadFileRequest: object("DownloadFileRequest", {
    conversationId: nullable(S()), path: optional(S({ minLength: 1, maxLength: 4096 })),
    attachmentId: optional(S({ minLength: 1, maxLength: 240 })),
    transferId: optional(S({ minLength: 36, maxLength: 36 })),
  }),
  MountedRepositoryRequest: object("MountedRepositoryRequest", { path: S({ minLength: 1, maxLength: 2048 }) }),
  RepositoryIDRequest: object("RepositoryIDRequest", { repositoryId: S({ minLength: 1, maxLength: 100 }) }),
  ConversationRequest: object("ConversationRequest", { conversationId: nullable(S()) }),
  GetLogsRequest: object("GetLogsRequest", {
    limit: nullable(I({ minimum: 1, maximum: 2000 })), cursor: nullable(S({ minLength: 1, maxLength: 2048 })),
    level: nullable(S({ enum: ["debug", "info", "warning", "error"] })),
    category: nullable(S({ minLength: 1, maxLength: 80 })), query: nullable(S({ minLength: 1, maxLength: 200 })),
    since: nullable(S({ minLength: 1, maxLength: 40 })),
    launch: nullable(S({ minLength: 1, maxLength: 64 })), conversation: nullable(S({ minLength: 1, maxLength: 64 })),
    request: nullable(S({ minLength: 1, maxLength: 64 })),
  }),
  ActionRequest: object("ActionRequest", {
    domain: S(), action: S(), args: nullable(json()), approve: nullable(B()),
    session: nullable(swift(Type.Object({ id: S({ minLength: 1 }), label: S({ minLength: 1 }), url: S({ minLength: 1 }) }, { additionalProperties: false }), "JSONValue")),
    pageUrl: nullable(S()),
  }),
  EvaluateRequest: object("EvaluateRequest", { domain: S(), script: S() }),
  ServiceRequest: object("ServiceRequest", { domain: S() }),
  NewConversationRequest: object("NewConversationRequest", {
    temporary: nullable(B()), providerId: nullable(S()), modelId: nullable(S()),
    agentEndpoint: nullable(S({ minLength: 1, maxLength: 2048 })),
  }),
  AddAgentRequest: object("AddAgentRequest", { name: S({ minLength: 1, maxLength: 100 }), endpoint: S({ minLength: 1, maxLength: 2048 }) }),
  AgentEndpointRequest: object("AgentEndpointRequest", { endpoint: S({ minLength: 1, maxLength: 2048 }) }),
  AttachmentInput: object("AttachmentInput", { name: S({ minLength: 1, maxLength: 240 }), data: data() }),
  SendConversationRequest: object("SendConversationRequest", {
    conversationId: nullable(S()), text: S(), wait: nullable(B()),
    attachments: nullable(A(R("AttachmentInput"), { maxItems: 10 })), skill: nullable(S({ minLength: 1, maxLength: 100 })),
  }),
  ConversationIDRequest: object("ConversationIDRequest", { conversationId: S({ minLength: 36, maxLength: 36 }) }),
  RenameConversationRequest: object("RenameConversationRequest", { conversationId: S({ minLength: 36, maxLength: 36 }), title: S({ minLength: 1, maxLength: 200 }) }),
  PinConversationRequest: object("PinConversationRequest", { conversationId: S({ minLength: 36, maxLength: 36 }), pinned: B() }),
  ConversationBlockRequest: object("ConversationBlockRequest", { conversationId: S({ minLength: 36, maxLength: 36 }), blockId: S({ minLength: 36, maxLength: 36 }) }),
  EditConversationRequest: object("EditConversationRequest", {
    conversationId: S({ minLength: 36, maxLength: 36 }), blockId: S({ minLength: 36, maxLength: 36 }), text: S({ minLength: 1 }),
  }),
  ConversationRepositoryRequest: object("ConversationRepositoryRequest", {
    conversationId: S({ minLength: 36, maxLength: 36 }), root: S({ minLength: 1, maxLength: 4096, description: "A root listed in the conversation's repositories." }),
  }),
  ConversationRepositoryDiffRequest: object("ConversationRepositoryDiffRequest", {
    conversationId: S({ minLength: 36, maxLength: 36 }), root: S({ minLength: 1, maxLength: 4096 }), path: S({ minLength: 1, maxLength: 4096 }),
  }),
  ConversationRepositorySwitchRequest: object("ConversationRepositorySwitchRequest", {
    conversationId: S({ minLength: 36, maxLength: 36 }), root: S({ minLength: 1, maxLength: 4096 }), branch: S({ minLength: 1, maxLength: 255 }),
  }),
  ConversationServicesRequest: object("ConversationServicesRequest", { conversationId: S({ minLength: 36, maxLength: 36 }), domains: A(S()) }),
  RespondConversationRequest: object("RespondConversationRequest", { conversationId: nullable(S()), promptId: S(), answer: S() }),
  SetKeyRequest: object("SetKeyRequest", {
    providerId: S(), key: nullable(S()), region: nullable(swift(Type.Union([Type.Literal("global"), Type.Literal("china")]), "LLMRegion")),
  }),
  SetRegionRequest: object("SetRegionRequest", { region: S() }),
  BootstrapFileInput: object("BootstrapFileInput", { name: S(), data: data() }),
  BootstrapFilesRequest: object("BootstrapFilesRequest", { artifacts: A(R("BootstrapFileInput")) }),
  WriteFileRequest: object("WriteFileRequest", { name: S(), data: data() }),
  RestoreWebsiteDataRequest: object("RestoreWebsiteDataRequest", { data: data() }),
  SetAttachedServiceRequest: object("SetAttachedServiceRequest", { domain: nullable(S()), domains: nullable(A(S())) }),
  PromptRequest: object("PromptRequest", { prompt: S() }),
  RepositoryGateRequest: object("RepositoryGateRequest", { domain: S(), action: S() }),
  VMRequest: object("VMRequest", { sessionId: nullable(S()) }),
  VMFunctionsRequest: object("VMFunctionsRequest", { function: nullable(S()) }),
  VMCallRequest: object("VMCallRequest", { sessionId: nullable(S()), function: S(), arguments: json() }),
  VMEvalRequest: object("VMEvalRequest", { sessionId: nullable(S()), script: S() }),
  ProviderModel: opaque("ProviderModel", "Existing ProviderModel Codable payload; not a new model catalog format."),
  Message: opaque("Message", "Existing tagged Agent Message Codable payload."),
  Block: opaque("Block", "Existing transcript Block Codable payload."),
  ProfileRow: object("ProfileRow", { id: S(), name: S(), location: S(), version: S(), active: B() }),
  ProfileResult: object("ProfileResult", { profile: R("ProfileRow"), memory: optional(S()), soul: optional(S()) }),
  FolderGrantRow: object("FolderGrantRow", { id: S(), name: S() }),
  ListFolderGrantsResult: object("ListFolderGrantsResult", { folders: A(R("FolderGrantRow")), unassignedFolders: optional(A(R("FolderGrantRow"))) }),
  DownloadFileResult: object("DownloadFileResult", {
    transferId: S({ minLength: 36, maxLength: 36 }), offset: I({ minimum: 0 }),
    size: I({ minimum: 0, maximum: 32 * 1024 * 1024 }), data: data(),
  }),
  FolderGrantResult: object("FolderGrantResult", { folder: R("FolderGrantRow") }),
  RepositoryRow: object("RepositoryRow", { id: S(), name: S(), provenance: S(), enabled: B(), state: S(), error: optional(S()) }),
  ListRepositoriesResult: object("ListRepositoriesResult", { repositories: A(R("RepositoryRow")) }),
  RepositoryResult: object("RepositoryResult", { repository: R("RepositoryRow") }),
  EmptyResult: object("EmptyResult", {}),
  ProfileDescription: object("ProfileDescription", {
    implementation: Type.Object({ name: S(), version: S(), build: S() }),
    device: Type.Optional(Type.Object({ name: S() }, { description: "The device this Ox app runs on." })),
    profile: Type.Optional(Type.Object({ id: S(), name: S() }, { description: "The Profile active on this device; Clients open it." })),
    protocols: Type.Record(S({ pattern: "^(.*)$" }), A(I({ minimum: 1 }))), methods: A(S()),
  }),
  ConversationRow: object("ConversationRow", {
    id: S(), title: S(), model: Type.Union([S(), Type.Null()]), createdAt: S(),
    lastActivity: Type.Union([S(), Type.Null()]), active: B(),
    state: optional(S({ enum: ["read", "unread", "stopped", "failed", "running", "awaiting"] })),
    agent: optional(R("ConversationAgent")),
    pinned: optional(B()), status: optional(S()), parentId: optional(S()),
  }),
  ConversationAgent: object("ConversationAgent", { name: S(), endpoint: S(), conversationId: optional(S()), model: optional(S()) }),
  AgentModelRow: object("AgentModelRow", { provider: S(), id: S(), name: S(), reasoning: B() }),
  AgentRow: object("AgentRow", {
    name: S(), endpoint: S(), status: S({ enum: ["checking", "online", "offline"] }), implementation: optional(S()),
    version: optional(S()), machine: optional(S()), folder: optional(S()), error: optional(S()), models: A(R("AgentModelRow")),
  }),
  ListAgentsResult: object("ListAgentsResult", { agents: A(R("AgentRow")) }),
  AgentResult: object("AgentResult", { agent: R("AgentRow") }),
  AgentConversationRow: object("AgentConversationRow", {
    id: S(), title: S(), cwd: S(), state: S(), origin: S(), updatedAt: S(), hostConversationId: optional(S()),
  }),
  ListAgentConversationsResult: object("ListAgentConversationsResult", { conversations: A(R("AgentConversationRow")) }),
  ListConversationsResult: object("ListConversationsResult", { conversations: A(R("ConversationRow")) }),
  ConversationTool: object("ConversationTool", { name: S(), description: S(), parameters: Type.Unknown(), strict: B() }),
  ConversationSnapshot: object("ConversationSnapshot", {
    id: S(), model: R("ProviderModel"), systemPrompt: S(), renderedSystemPrompt: S(), soul: S(), memory: S(),
    tools: A(R("ConversationTool")), messages: A(R("Message")), blocks: A(R("Block")),
    isBusy: optional(B()), pendingPrompt: optional(R("PendingConversationPrompt")),
  }),
  PendingConversationPrompt: object("PendingConversationPrompt", {
    id: S(), prompt: S(), options: A(S()), allowsCustomAnswer: B(), requiresApp: B(), fields: optional(A(R("PendingConversationPromptField"))),
  }),
  PendingConversationPromptField: object("PendingConversationPromptField", { name: S(), label: S() }),
  TurnEnding: object("TurnEnding", { kind: Type.Union([Type.Literal("stopped"), Type.Literal("failed")]), message: optional(S()) }),
  FollowIntent: object("FollowIntent", { label: S(), message: S() }),
  QueuedConversationMessage: object("QueuedConversationMessage", { id: S(), text: S(), attachments: A(S()) }),
  ConversationView: object("ConversationView", {
    id: S(), title: S(), providerId: S(), model: R("ProviderModel"), temporary: B(), blocks: A(R("Block")), isBusy: B(),
    status: S(), pendingPrompt: optional(R("PendingConversationPrompt")), turnEnding: optional(R("TurnEnding")),
    followIntents: A(R("FollowIntent")), queued: A(R("QueuedConversationMessage")), services: A(S()),
    parentId: optional(S()), parentTitle: optional(S()), contextFill: optional(R("ContextFill")), agentName: optional(S()),
    repositories: optional(A(R("GitRepositoryRow"), { description: "Git repositories a remote agent ran git in during this conversation." })),
    workingDirectory: optional(S({ description: "The remote agent's working directory, for matching git commands to repositories." })),
  }),
  GitRepositoryRow: object("GitRepositoryRow", {
    root: S(), name: S(), remote: optional(S()),
    summary: optional(Type.Object({ branch: optional(S()), ahead: I(), behind: I(), changes: I(), checkedAt: S() })),
  }),
  GitStatusResult: object("GitStatusResult", {
    branch: optional(S()), upstream: optional(S()), ahead: I(), behind: I(), changes: I(),
    commits: A(Type.Object({ sha: S(), subject: S() })),
    files: A(Type.Object({ path: S(), status: S(), added: optional(I()), deleted: optional(I()) })),
    truncated: B(), checkedAt: S(), branches: optional(A(S())),
  }),
  GitDiffResult: object("GitDiffResult", { diff: S(), binary: B(), truncated: B() }),
  ConversationViewResult: object("ConversationViewResult", { data: R("ConversationView") }),
  UsageTally: object("UsageTally", {
    calls: I(), unreported: I(), failed: I(), input: I(), cachedInput: I(), cacheWriteInput: optional(I()), output: I(),
    cost: optional(S({ enum: ["billed", "estimated"] })), costTotal: Type.Number(), costedCalls: I(),
  }),
  ModelUsage: object("ModelUsage", { model: S(), tally: R("UsageTally") }),
  ContextFill: object("ContextFill", { used: I(), limit: I() }),
  ContextLayoutPart: object("ContextLayoutPart", { label: S(), tokens: I() }),
  ContextLayoutEntry: object("ContextLayoutEntry", { id: S(), tokens: I(), parts: optional(A(R("ContextLayoutPart"))) }),
  ConversationUsageResult: object("ConversationUsageResult", {
    complete: B(), agentName: S(), total: R("UsageTally"), models: A(R("ModelUsage")), compactions: I(),
    contextFill: optional(R("ContextFill")), layout: optional(A(R("ContextLayoutEntry"))),
  }),
  ConversationIDResult: object("ConversationIDResult", { conversationId: S() }),
  SkillRow: object("SkillRow", { name: S(), description: S(), services: A(S()) }),
  ListSkillsResult: object("ListSkillsResult", { skills: A(R("SkillRow")) }),
  RespondConversationResult: object("RespondConversationResult", { conversationId: S(), promptId: S() }),
  GetConversationResult: object("GetConversationResult", { data: optional(R("ConversationSnapshot")) }),
  NewConversationResult: object("NewConversationResult", { conversationId: S(), temporary: B(), model: S() }),
  SendConversationResult: object("SendConversationResult", {
    conversationId: S(), outcome: Type.Union([
      Type.Literal("queued"), Type.Literal("completed"), Type.Literal("failed"), Type.Literal("cancelled"), Type.Literal("needsAttention"),
    ]),
    text: optional(S()), error: optional(S()),
  }),
  StopConversationResult: object("StopConversationResult", { conversationId: S(), wasRunning: B() }),
  ValueResult: object("ValueResult", { value: Type.Unknown() }),
  VMLog: object("VMLog", { level: S(), message: S() }),
  VMControlResult: object("VMControlResult", { value: optional(Type.Unknown()), logs: optional(A(R("VMLog"))) }),
  PageRow: object("PageRow", { url: Type.Unknown(), title: Type.Unknown(), isLoading: B(), progress: Type.Number(), canGoBack: B(), canGoForward: B() }),
  ServiceRow: object("ServiceRow", {
    domain: S(), title: S(), phase: S(), navigation: S(), activeInvocations: I(), queuedInvocations: I(),
    pendingEvaluations: I(), pageCount: I(), signIn: S(), page: optional(R("PageRow")), manifest: optional(Type.Unknown()),
    actions: optional(A(Type.Unknown())), favicon: optional(S()),
  }),
  ListServicesResult: object("ListServicesResult", { services: A(R("ServiceRow")) }),
  SyncServicesResult: object("SyncServicesResult", { head: Type.Unknown(), changed: A(S()), services: I() }),
  ModelRow: object("ModelRow", {
    id: S(), providerModelID: S(), variant: optional(S()), displayName: S(), maxTokens: I(), maxContext: I(),
    supportsTools: B(), reasoning: B(), reasoningEfforts: A(S()), selectedReasoningEffort: optional(S()),
    inputModalities: A(S()), outputModalities: A(S()), wireProtocol: optional(S()),
  }),
  ProviderRow: object("ProviderRow", {
    id: S(), displayName: S(), regions: A(S()), supportsTools: B(), reasoningPolicy: S(), promptCacheRouting: optional(S()),
    maxTokensField: optional(S()), credentialID: S(), endpoint: optional(S()), models: A(R("ModelRow")),
  }),
  DefaultModel: object("DefaultModel", { providerId: S(), modelId: S() }),
  ListProvidersResult: object("ListProvidersResult", { region: S(), providers: A(R("ProviderRow")), defaultModel: optional(R("DefaultModel")) }),
  LogError: object("LogError", {
    type: S(), domain: S(), code: I(), message: S(), detail: optional(S()), underlying: optional(A(R("LogError"))),
  }),
  LogRow: object("LogRow", {
    seq: I(), time: S(), level: S(), category: S(), thread: S(), location: S(), message: S(),
    launch: optional(S()), conversation: optional(S()), submission: optional(S()), turn: optional(S()), request: optional(S()),
    error: optional(R("LogError")),
  }),
  GetLogsResult: object("GetLogsResult", { logs: A(R("LogRow")), nextCursor: optional(S()), hasMore: optional(B()) }),
  ComposerFormattingResult: object("ComposerFormattingResult", {
    text: S(), hasForegroundColor: B(), visibleHasOrangeForeground: B(), visibleHasPrimaryForeground: B(), visibleHasMarkedText: B(),
  }),
  BootstrapFilesResult: object("BootstrapFilesResult", { artifacts: optional(A(S())) }),
  WebsiteDataResult: object("WebsiteDataResult", { data: optional(data()), bytes: optional(I()) }),
  RepositorySaveGateResult: object("RepositorySaveGateResult", { entered: optional(B()) }),
};

type SchemaName = keyof typeof Schemas;
const method = (swiftCase: string, params: SchemaName, result: SchemaName) => ({ swiftCase, params, result });
export const Methods = {
  "profile.describe": method("describe", "EmptyRequest", "ProfileDescription"),
  "profile.inspect": method("inspectProfile", "EmptyRequest", "ProfileResult"),
  "profile.update": method("updateProfile", "UpdateProfileRequest", "ProfileResult"),
  "files.list": method("listFolderGrants", "EmptyRequest", "ListFolderGrantsResult"),
  "files.mount": method("mountFolder", "EmptyRequest", "FolderGrantResult"),
  "files.assign": method("assignFolder", "FolderGrantRequest", "EmptyResult"),
  "files.unmount": method("unmountFolder", "FolderGrantRequest", "EmptyResult"),
  "files.download": method("downloadFile", "DownloadFileRequest", "DownloadFileResult"),
  "repositories.list": method("listRepositories", "EmptyRequest", "ListRepositoriesResult"),
  "repositories.connectFolder": method("connectRepositoryFolder", "MountedRepositoryRequest", "RepositoryResult"),
  "repositories.disconnectFolder": method("disconnectRepositoryFolder", "RepositoryIDRequest", "EmptyResult"),
  "debug.durable.storage": method("durableStorage", "DurableCommandParameters", "DurableCommandResult"),
  "debug.durable.conversation": method("durableConversation", "DurableCommandParameters", "DurableCommandResult"),
  "services.invoke": method("invokeAction", "ActionRequest", "ValueResult"),
  "services.evaluate": method("evaluate", "EvaluateRequest", "ValueResult"),
  "services.reload": method("reloadService", "ServiceRequest", "ValueResult"),
  "services.refreshAuth": method("refreshServiceAuth", "ServiceRequest", "ValueResult"),
  "services.list": method("listServices", "EmptyRequest", "ListServicesResult"),
  "services.sync": method("syncServices", "EmptyRequest", "SyncServicesResult"),
  "conversations.list": method("listConversations", "EmptyRequest", "ListConversationsResult"),
  "conversations.get": method("getConversation", "ConversationRequest", "GetConversationResult"),
  "conversations.open": method("openConversation", "ConversationRequest", "GetConversationResult"),
  "conversations.respond": method("respondConversation", "RespondConversationRequest", "RespondConversationResult"),
  "conversations.new": method("newConversation", "NewConversationRequest", "NewConversationResult"),
  "conversations.send": method("sendConversation", "SendConversationRequest", "SendConversationResult"),
  "conversations.stop": method("stopConversation", "ConversationRequest", "StopConversationResult"),
  "conversations.view": method("viewConversation", "ConversationIDRequest", "ConversationViewResult"),
  "conversations.usage": method("conversationUsage", "ConversationIDRequest", "ConversationUsageResult"),
  "conversations.rename": method("renameConversation", "RenameConversationRequest", "EmptyResult"),
  "conversations.pin": method("pinConversation", "PinConversationRequest", "EmptyResult"),
  "conversations.delete": method("deleteConversation", "ConversationIDRequest", "EmptyResult"),
  "conversations.branch": method("branchConversation", "ConversationBlockRequest", "ConversationIDResult"),
  "conversations.retryFailed": method("retryFailedConversation", "ConversationIDRequest", "ConversationIDResult"),
  "conversations.edit": method("editConversation", "EditConversationRequest", "ConversationIDResult"),
  "conversations.cancelQueued": method("cancelQueuedConversation", "ConversationBlockRequest", "EmptyResult"),
  "conversations.repositoryStatus": method("conversationRepositoryStatus", "ConversationRepositoryRequest", "GitStatusResult"),
  "conversations.repositoryDiff": method("conversationRepositoryDiff", "ConversationRepositoryDiffRequest", "GitDiffResult"),
  "conversations.repositorySwitch": method("conversationRepositorySwitch", "ConversationRepositorySwitchRequest", "GitStatusResult"),
  "conversations.setServices": method("setConversationServices", "ConversationServicesRequest", "EmptyResult"),
  "skills.list": method("listSkills", "EmptyRequest", "ListSkillsResult"),
  "providers.list": method("listProviders", "EmptyRequest", "ListProvidersResult"),
  "agents.list": method("listAgents", "EmptyRequest", "ListAgentsResult"),
  "agents.add": method("addAgent", "AddAgentRequest", "AgentResult"),
  "agents.remove": method("removeAgent", "AgentEndpointRequest", "EmptyResult"),
  "agents.conversations": method("listAgentConversations", "AgentEndpointRequest", "ListAgentConversationsResult"),
  "logs.list": method("getLogs", "GetLogsRequest", "GetLogsResult"),
  "debug.composer.formatting": method("getComposerFormatting", "EmptyRequest", "ComposerFormattingResult"),
  "debug.repositories.saveGate": method("repositoryGate", "RepositoryGateRequest", "RepositorySaveGateResult"),
  "vm.inspect": method("vmInspect", "VMRequest", "VMControlResult"),
  "vm.functions": method("vmFunctions", "VMFunctionsRequest", "VMControlResult"),
  "vm.call": method("vmCall", "VMCallRequest", "VMControlResult"),
  "vm.eval": method("vmEval", "VMEvalRequest", "VMControlResult"),
  "debug.artifacts.bootstrap": method("bootstrapFiles", "BootstrapFilesRequest", "BootstrapFilesResult"),
  "debug.artifacts.write": method("writeFile", "WriteFileRequest", "EmptyResult"),
  "debug.websiteData.export": method("exportWebsiteData", "EmptyRequest", "WebsiteDataResult"),
  "debug.websiteData.restore": method("restoreWebsiteData", "RestoreWebsiteDataRequest", "WebsiteDataResult"),
  "debug.providers.setKey": method("setKey", "SetKeyRequest", "EmptyResult"),
  "debug.region.set": method("setRegion", "SetRegionRequest", "EmptyResult"),
  "debug.conversations.attachServices": method("setAttachedService", "SetAttachedServiceRequest", "EmptyResult"),
  "debug.composer.setDraft": method("setComposerDraft", "PromptRequest", "EmptyResult"),
  "debug.composer.setMarkedText": method("setComposerMarkedText", "PromptRequest", "EmptyResult"),
  "debug.pasteboard.setImage": method("setPasteboardImage", "EmptyRequest", "EmptyResult"),
  "debug.pasteboard.setRichText": method("setPasteboardRichText", "PromptRequest", "EmptyResult"),
  "debug.share.stageNote": method("stageSharedNote", "PromptRequest", "EmptyResult"),
  "debug.conversation.setEditDraft": method("setEditDraft", "PromptRequest", "EmptyResult"),
} as const;

const id = Type.Union([S(), Type.Number(), Type.Null()]);
export const RequestSchema = object("Request", {
  jsonrpc: Type.Literal("2.0"), id: optional(id), method: S(),
  params: optional(Type.Union([Type.Record(S({ pattern: "^(.*)$" }), Type.Unknown()), A(Type.Unknown(), { maxItems: 0 })])),
});
export const ErrorSchema = object("Error", { code: I(), message: S(), data: optional(Type.Unknown()) });
export const ResponseSchema = Type.Union([
  object("SuccessResponse", { jsonrpc: Type.Literal("2.0"), id, result: Type.Unknown(), error: optional(Type.Never()) }),
  object("ErrorResponse", { jsonrpc: Type.Literal("2.0"), id, error: ErrorSchema, result: optional(Type.Never()) }),
], { $id: "Response" });
export const RequestBatchSchema = A(RequestSchema, { $id: "RequestBatch", minItems: 1, maxItems: 64 });
export const ResponseBatchSchema = A(ResponseSchema, { $id: "ResponseBatch", minItems: 1 });

export type MethodName = keyof typeof Methods;
export type ProfileDescription = Static<typeof Schemas.ProfileDescription>;
export type ConversationRow = Static<typeof Schemas.ConversationRow>;
export type SendConversationResult = Static<typeof Schemas.SendConversationResult>;
export type ConversationOutcome = SendConversationResult["outcome"];
