export const fileBytes = 32 * 1024 * 1024;

export type ModelChoice = { provider: string; id: string; name: string; reasoning: boolean; images?: boolean; thinkingLevels?: Thinking[] };
export type ProviderChoice = { id: string; name: string; configured: boolean; models: ModelChoice[]; auth: "key" | "oauth" | "ambient";
  icon?: string; acceptsKey?: boolean; loginLabel?: string; accountLabel?: string; website?: string; refreshable?: boolean;
  access?: "account" | "key"; plan?: string; notice?: string; offer?: string; offerPriority?: number; regions?: string[]; subscription?: boolean;
  custom?: { url: string; model: string; reasoning: boolean; hasKey: boolean } };
export type ProviderLogin = { provider: string; code?: string };
export const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = typeof thinkingLevels[number];
export type Appearance = "system" | "light" | "dark";
export type SecretType = "account" | "apiKey" | "token";
export type SecretInfo = { id: string; name: string; fields: string[]; available: boolean; type?: SecretType; serviceID?: string; access: Record<string, ActionPolicy> };
export type ActionPolicy = "ask" | "allow" | "block";
export type Attachment = { id: string; name: string; mime: string; size: number; deleted?: true };
export type FilePreview = { text?: string; url?: string; mime: string; name?: string; size?: number; previewUnavailable?: boolean; canvas?: boolean };
export type Message = {
  id: string; role: "user" | "assistant" | "tool"; text: string; time: number;
  background?: string; thinking?: string; action?: string; failed?: boolean; compacted?: boolean; progress?: boolean; skill?: SkillInvocation; parentEntry?: number; attachments?: Attachment[]; steps?: Step[]; omittedSteps?: number; shoveler?: Shoveler;
};
export type ShovelerCard = { image?: string; title?: string; description?: string; badge?: string; artifact?: FileItem };
export type Shoveler = { cards: ShovelerCard[] };
export type StepSource = { kind: "file" | "service" | "web" | "skill" | "repository" | "conversation" | "results"; value: string; label?: string; changed?: true };
export type Step = { id: string; name: string; purpose: string; state: "running" | "succeeded" | "failed"; sources?: StepSource[] };
export type StepDetail = { name: string; purpose: string; state: Step["state"]; input?: string; output?: string; error?: string; inputShortened?: boolean; outputShortened?: boolean };
export type SkillInvocation = { name: string; description: string; source: Skill["source"] };
export type FollowIntent = { label: string; message: string };
export type Withdrawal = { text: string; attachments: Attachment[] };
export type TurnEnding = { kind: "stopped" } | { kind: "failed"; message: string; reason: "error" | "length" };
export type AgentModel = { provider: string; id: string };
export type AgentModelChoice = AgentModel & { name: string; reasoning: boolean; thinkingLevels: string[] };
export type AgentChoice = { name: string; endpoint: string; status: "checking" | "online" | "offline"; isDefault: boolean; models: AgentModelChoice[]; defaultModel?: AgentModel; defaultThinking?: string;
  implementation?: string; version?: string; machine?: string; cwd?: string; error?: string };
export type AgentList = { agents: AgentChoice[]; defaultEndpoint?: string };
export type ConversationRepository = { root: string; name: string; remote?: string; summary?: { branch?: string; ahead: number; behind: number; changes: number; checkedAt: string } };
export type ConversationAgent = { endpoint: string; name: string; status: AgentChoice["status"]; link: "idle" | "connecting" | "open"; machine?: string; model?: AgentModel; modelName?: string; models: AgentModelChoice[];
  thinking?: string; thinkingLevels: string[]; folder?: string; cwd?: string; repositories: ConversationRepository[] };
export type AgentSelection = { endpoint: string; model?: AgentModel; thinking?: string; folder?: string };
export type ConversationGitChange = { path: string; status: string; added?: number; deleted?: number };
export type ConversationGitStatus = { branch?: string; upstream?: string; ahead: number; behind: number; changes: number; commits: { sha: string; subject: string; date?: string }[];
  files: ConversationGitChange[]; truncated: boolean; checkedAt: string; branches?: string[] };
export type ConversationGitDiff = { diff: string; binary: boolean; truncated: boolean };
export type Conversation = {
  agent?: ConversationAgent;
  id: string; title: string; updated: number; favorite: boolean; unread?: boolean; temporary?: boolean;
  model?: ModelChoice; thinking?: Thinking; parent?: string; services: string[]; messages: Message[]; running?: boolean; queued?: QueuedMessage[]; fill?: ContextFill; ending?: TurnEnding; follow?: FollowIntent[];
  executions?: BackgroundJob[]; reviewing?: string;
};
export type BackgroundJob = { id: string; purpose: string; status: "scheduled" | "running" | "delivering" | "succeeded" | "failed" | "interrupted" | "cancelled"; runAt: number; repeat?: string; output?: string; error?: string; truncated: boolean };
export type ContextFill = { used: number; limit: number };
export type UsageTally = { calls: number; unreported: number; failed: number; input: number; cached: number; cacheWrites: number; output: number; cost: number; costed: number };
export type ContextPart = { id: "system" | "tools" | "user" | "assistant" | "thinking" | "toolResults" | "attachments" | "summary"; tokens: number; parts?: { label: string; tokens: number }[] };
export type ConversationUsage = { total: UsageTally; models: { name: string; tally: UsageTally }[]; summarized: number; fill?: ContextFill; layout: ContextPart[] };
export type QueuedMessage = { id: string; text: string; editable: boolean; skill?: SkillInvocation; attachments?: Attachment[] };
export type ConversationChild = { key: string; id: string; title: string; state: "running" | "needsUser" | "idle" | "stopped" | "failed" };
export type Profile = { id: string; name: string; folder: string };
export type ProfileSummary = Profile & { location: "local" | "external"; state: "available" | "missing"; agent?: string };
export type ProfileDetail = { state: "current" | "needsOpening"; allowsConnections: boolean; agent?: string };
export type MCPTransport = "auto" | "streamable-http" | "sse";
export type WebSession = { id: string; label: string; url: string };
export type Service = { id: string; name: string; icon?: string; description: string; kind: "web" | "api" | "device" | "mcp"; url?: string; transport?: MCPTransport; revision?: string; connected?: boolean; local?: boolean; repository?: string; enabled?: boolean; actions: { id: string; label?: string; description: string; approval: string; input?: unknown }[] };
export type ServiceMatch = { id: string; action?: string; label?: string };
export type MCPConnection = { state: "connected"; icon?: string } | { state: "signIn" } | { state: "failed"; message: string };
export type ActionPolicySelection = { selected: ActionPolicy | "inherit"; inherited?: ActionPolicy; resolved?: ActionPolicy };
export type ActionPolicyEntry = ActionPolicySelection & { id: string; label: string; description?: string };
export type PolicyTarget = { service?: string; action?: string; builtIn?: boolean };
export type RepositoryInfo = { name: string; path: string; provenance: "bundled" | "local" | "remote" | "mounted"; origin?: string; commit?: string; synced?: number; error?: string;
  services: { id: string; runtime: string; name: string; enabled: boolean }[]; skills: string[] };
export type ServiceImport = { token: string; service: Service; replacing: boolean; source: string };
export type SkillDraft = { name: string; description: string; instructions: string; services: string[] };
export type Skill = { name: string; description: string; source: "system" | "profile" | "repository"; owner: string; writable: boolean };
export type SkillDetail = Skill & SkillDraft & { local: boolean };
export type SkillConflict = { name: string; candidates: { id: string; name: string }[]; selected?: string };
export type SkillImport = { token: string; name: string; description: string; services: string[]; exists: boolean };
export type ConversationImport = { token: string; title: string; messages: number; files: number; bytes: number; compacted: boolean; services: string[] };
export type ImportProposal = { type: "serviceImport"; proposal: ServiceImport } | { type: "skillImport"; proposal: SkillImport } | { type: "conversationImport"; proposal: ConversationImport };
export type FileItem = { name: string; path: string; kind: "directory" | "file"; size: number; mime?: string; modified?: number; deleted?: true };
export type ScheduleRecurrence = { type: "once"; fireAt: string } | { type: "interval"; seconds: number } |
  { type: "daily"; hour: number; minute: number; timeZone: string } | { type: "weekly"; hour: number; minute: number; timeZone: string; weekday: number };
export type Schedule = { id: string; name: string; prompt: string; next?: number; interval?: number; recurrence?: ScheduleRecurrence;
  condition?: string; deadline?: number; enabled: boolean; model?: ModelChoice; status?: string; readOnly?: boolean };
export type ScheduleList = { items: Schedule[]; migrationWarning?: string };
export type UserForm = {
  fields: { name: string; label: string; kind: "text" | "secure" | "code"; prefill?: string; contentType?: "username" | "password" | "oneTimeCode" }[];
  link?: { url: string; label: string };
  services?: { name: string; destination: string; saved: boolean; fields?: string[] }[];
  plain?: boolean;
};
export type ServiceLogin = { domain: string; icon?: string; mcp: boolean; working?: boolean };
export type Request = {
  id: string; conversation: string; title: string; detail: string; kind: "approval" | "choice" | "secret" | "callback" | "handoff" | "form" | "login";
  login?: ServiceLogin;
  choices?: string[]; custom?: boolean; args?: unknown; status?: string; form?: UserForm; time?: number; answers?: { label: string; value: string }[]; optional?: boolean; page?: string;
};
export type Preferences = { appearance: Appearance; locale: string; speechLocale: string; notifications: boolean; followUps: boolean; onboarding: boolean };
export type StartupRecovery = "manual" | "updateBuild" | "earlierPreview" | "locateFolder";
export type StartupFailure = { recovery: StartupRecovery; message: string; profile?: { id: string; name: string }; profiles: { id: string; name: string }[] };
export type Snapshot = {
  profiles: ProfileSummary[]; profile: Profile; conversations: Omit<Conversation, "messages">[];
  providers: ProviderChoice[]; selectedModel?: ModelChoice; preferences: Preferences; mounts: { name: string; folder: string; id?: string }[];
  allowsConnections: boolean; memoryIntentDisplays: number;
};
export type AppEvent =
  | { type: "conversation"; profile: string; value: Conversation }
  | { type: "summary"; profile: string; value: Omit<Conversation, "messages"> }
  | { type: "removed"; profile: string; id: string }
  | { type: "serviceName"; profile: string; id: string; name: string }
  | { type: "state"; value: Snapshot }
  | { type: "request"; value: Request }
  | { type: "finished"; profile: string; id: string; title: string; body: string }
  | { type: "notice"; text: string; error?: boolean }
  | { type: "confirm"; id: number; title: string; message: string; action: string; cancel?: string }
  | { type: "profileProgress"; value?: number }
  | { type: "fileChanged"; path: string }
  | { type: "login"; value?: ProviderLogin }
  | { type: "open"; id: string }
  | { type: "defaultModel"; model: ModelChoice }
  | { type: "import"; value: ImportProposal }
  | { type: "speech"; id: string; transcript?: string; level?: number; failure?: string }
  | { type: "share"; text?: string; url?: string; attachments?: Attachment[] };
export interface Calls {
  snapshot: [void, Snapshot];
  preferences: [Partial<Preferences>, Snapshot];
  providers: [void, ProviderChoice[]];
  providerKey: [{ provider: string; key: string }, ProviderChoice[]];
  providerCustom: [{ id?: string; name: string; url: string; model: string; key: string; reasoning: boolean }, { provider: string; providers: ProviderChoice[] }];
  providerDiscover: [{ id?: string; url: string; key: string }, { id: string; name: string }[]];
  providerRemove: [{ provider: string }, ProviderChoice[] | undefined];
  providerLoginOpen: [void, void];
  providerLoginCancel: [void, void];
  providerLogin: [{ provider: string }, ProviderChoice[]];
  providerRefresh: [{ provider: string }, ProviderChoice[]];
  providerLogout: [{ provider: string }, ProviderChoice[] | undefined];
  modelDefault: [{ model: ModelChoice }, Snapshot];
  conversation: [{ id: string }, Conversation];
  conversationChildren: [{ id: string }, ConversationChild[]];
  conversationClear: [void, void];
  search: [{ query: string }, Snapshot["conversations"]];
  send: [{ id?: string; text: string; temporary: boolean; model?: ModelChoice; thinking?: Thinking; services: string[]; attachments: Attachment[]; skill?: string; agent?: AgentSelection | null }, Conversation];
  rerun: [{ id: string; entry: number; text: string }, Conversation];
  stop: [{ id: string }, void];
  backgroundCancel: [{ id: string; job: string }, void];
  cancelQueued: [{ id: string; queued: string }, Conversation];
  withdrawQueued: [{ id: string }, Withdrawal | null];
  retry: [{ id: string }, void];
  rename: [{ id: string; title: string }, Conversation];
  favorite: [{ id: string; value: boolean }, Conversation];
  remove: [{ id: string; confirmed?: boolean }, void];
  confirmAnswer: [{ id: number; value: boolean }, void];
  fork: [{ id: string; entry?: number }, Conversation];
  conversationOptions: [{ id: string; model?: ModelChoice; thinking?: Thinking; services?: string[] }, Conversation];
  agents: [void, AgentList];
  agentAdd: [{ name: string; address: string }, AgentList];
  agentRemove: [{ endpoint: string }, AgentList];
  agentDefault: [{ endpoint: string | null }, AgentList];
  agentDefaultModel: [{ endpoint: string; model: AgentModel | null }, AgentList];
  agentRefresh: [{ endpoint?: string }, AgentList];
  conversationAgent: [{ id: string; endpoint?: string | null; model?: AgentModel | null; thinking?: string | null }, Conversation];
  conversationRepositoryStatus: [{ id: string; root: string }, ConversationGitStatus];
  conversationRepositoryDiff: [{ id: string; root: string; path: string }, ConversationGitDiff];
  conversationRepositorySwitch: [{ id: string; root: string; branch: string }, ConversationGitStatus];
  conversationExport: [{ id: string }, boolean];
  conversationImport: [void, ConversationImport | null];
  conversationImportConfirm: [{ token: string }, Conversation];
  profileCreate: [{ name: string; parent?: string }, Snapshot];
  profileParent: [void, string | null];
  profileDetail: [{ id: string }, ProfileDetail];
  profileMove: [{ id: string }, Snapshot | null];
  profileRemove: [{ id: string }, Snapshot | null];
  profileOpen: [void, Snapshot | null];
  profileLocate: [{ id: string } | void, Snapshot | null];
  startupStatus: [void, StartupFailure | null];
  profileSwitch: [{ id: string }, Snapshot];
  profileRename: [{ id?: string; name: string }, Snapshot];
  profileAllowConnections: [{ id?: string; allowed: boolean }, Snapshot];
  profileBackup: [{ id: string } | void, boolean];
  profileReveal: [{ id: string } | void, void];
  memory: [{ name: "MEMORY.md" | "SOUL.md"; value?: string; profile?: string }, string];
  files: [{ path: string; profile?: string }, FileItem[]];
  conversationUsage: [{ id: string }, ConversationUsage];
  imageLoad: [{ url: string }, string];
  fileExists: [{ path: string; profile?: string }, boolean];
  fileRead: [{ path: string; profile?: string; excerpt?: boolean }, FilePreview];
  fileWrite: [{ path: string; text: string; profile?: string }, void];
  fileRemove: [{ path: string; profile?: string }, boolean];
  fileSave: [{ path: string; profile?: string }, boolean];
  fileRename: [{ path: string; name: string; profile?: string }, string];
  fileThumbnail: [{ path: string; profile?: string }, string | null];
  fileOpen: [{ path: string; profile?: string }, void];
  fileReveal: [{ path: string; profile?: string }, void];
  fileWatch: [{ path: string; profile?: string } | null, void];
  conversationFiles: [{ id: string }, FileItem[]];
  mountAdd: [void, Snapshot | null];
  mountRemove: [{ name: string }, Snapshot];
  attachmentImport: [{ path: string; profileID?: string }, Attachment];
  attachmentPaste: [{ name: string; mime: string; bytes: ArrayBuffer; profileID?: string }, Attachment];
  attachmentDiscard: [{ id: string }, void];
  attachmentPreview: [{ id: string }, string];
  skills: [{ profile?: string } | void, Skill[]];
  skillConflicts: [{ profile?: string } | void, SkillConflict[]];
  skillSelect: [{ name: string; source: string; profile?: string }, void];
  skillRead: [{ name: string; profile?: string }, SkillDetail];
  skillSave: [{ original?: string; skill: SkillDraft; profile?: string }, Skill];
  skillCustomize: [{ name: string; profile?: string }, Skill];
  skillShare: [{ name: string }, void];
  skillExport: [{ name: string; profile?: string }, boolean];
  skillImport: [{ profile?: string } | void, SkillImport | null];
  skillImportConfirm: [{ token: string; resolution: "add" | "replace" | "copy" }, Skill];
  skillRemove: [{ name: string; profile?: string }, boolean];
  stepDetail: [{ conversation: string; step: string }, StepDetail | null];
  services: [void, Service[]];
  serviceSearch: [{ query: string }, ServiceMatch[]];
  serviceMCPConnect: [{ id: string; signIn?: boolean }, MCPConnection];
  serviceRename: [{ id: string; name: string }, void];
  actionPolicies: [void, { all: ActionPolicySelection; builtIn: ActionPolicySelection; services: ({ id: string; name: string; icon?: string } & ActionPolicySelection)[] }];
  actionPolicyEntries: [{ service?: string }, { all: ActionPolicySelection; actions: ActionPolicyEntry[] }];
  actionPolicy: [PolicyTarget & { value?: ActionPolicy | "inherit" }, { selected: ActionPolicy | "inherit"; effective: ActionPolicy }];
  canvasService: [{ token: string; name: string; args: unknown }, unknown];
  canvasClose: [{ token: string }, void];
  serviceKey: [{ id: string; key: string; username?: string }, void];
  serviceAPICredential: [{ id: string }, { mode: "apiKey" | "basic" | "bearer" | "oauth2" | "none"; state: string; signInHost?: string }];
  serviceConnectAPIAccount: [{ id: string }, void];
  serviceOpen: [{ id: string }, void];
  serviceInspect: [{ id: string; conversation?: string }, void];
  serviceWebsiteAccounts: [{ id: string }, { destination: string; accounts: { key: string; displayName: string }[] } | null];
  serviceSaveWebsiteAccount: [{ id: string; destination: string; name: string; username: string; password: string }, void];
  browserOpen: [{ url?: string }, void];
  visitedSites: [void, string[]];
  websiteOpen: [{ id?: string; url: string; temporary: boolean; model?: ModelChoice; thinking?: Thinking; services: string[] }, Conversation];
  serviceInvoke: [{ id: string; action: string; args: unknown; conversation?: string; session?: WebSession; pageUrl?: string }, unknown];
  serviceImport: [{ folder?: boolean }, ServiceImport | null];
  serviceImportConfirm: [{ token: string }, Service];
  serviceConnectMCP: [{ endpoint: string; name?: string; transport?: MCPTransport; replace?: string; revision?: string }, Service];
  serviceMCPAuthorization: [{ id: string; clear?: boolean }, boolean];
  serviceExport: [{ id: string }, boolean];
  serviceClearWebsiteData: [{ id: string }, boolean];
  serviceRemove: [{ id: string; conversation?: string }, boolean];
  repositories: [void, { id: string; name: string; folder: string; origin?: string }[]];
  repositoryClone: [{ origin: string; token: string; commit?: string }, void];
  repositoryList: [void, { repositories: (RepositoryInfo & { id: string; enabled: boolean })[] }];
  repositoryDetails: [{ id: string }, RepositoryInfo];
  repositoryConflicts: [void, { service: string; selectedRepository: string | null; candidates: { repository: string; name: string; path: string }[] }[]];
  repositoryResolve: [{ service: string; repository: string }, void];
  repositoryExportLocal: [void, boolean];
  repositorySetEnabled: [{ id: string; enabled: boolean; service?: string }, void];
  repositorySync: [{ id: string }, void];
  repositoryAdd: [void, boolean];
  repositoryRemove: [{ id: string }, boolean];
  secrets: [void, SecretInfo[]];
  secretAdd: [{ key: string; type: SecretType; domain?: string; fields: Record<string, string> }, void];
  secretShow: [{ id: string }, Record<string, string>];
  secretUpdate: [{ id: string; fields: Record<string, string> }, void];
  secretMap: [{ id: string; type: SecretType; fields: Record<string, string> }, void];
  secretAccess: [{ id: string; consumer: string; value: ActionPolicy | "inherit" }, void];
  secretRemove: [{ id: string }, boolean];
  schedules: [void, ScheduleList];
  scheduleSave: [{ schedule: Schedule }, ScheduleList];
  scheduleRemove: [{ id: string }, void];
  scheduleRun: [{ id: string }, Conversation];
  respond: [{ id: string; answer: string }, void];
  pagePreview: [{ conversation: string; page: string; image: boolean }, { host: string; image?: string }];
  pageInspect: [{ conversation: string; page: string }, void];
  respondForm: [{ id: string; fields: Record<string, string> }, void];
  requests: [{ id: string }, Request[]];
  openExternal: [{ url: string }, void];
  notificationState: [void, "on" | "blocked"];
  notificationSettings: [void, void];
  memoryIntentShown: [void, void];
  speechLanguages: [void, string[]];
  speechStart: [{ id: string; locale: string }, void];
  speechFinish: [{ id: string }, string];
  speechCancel: [{ id: string }, void];
  logs: [void, void];
  licenses: [void, void];
}
export type Call = keyof Calls;
export type CallError = { code: "denied" | "invalidInput" | "failed"; message: string };
export type CallResult = { ok: true; value: unknown } | { ok: false; error: CallError };
export interface Desktop {
  invoke<K extends Call>(call: K, input: Calls[K][0]): Promise<Calls[K][1]>;
  attach(file: File, profileID?: string): Promise<Attachment>;
  subscribe(listener: (event: AppEvent) => void): () => void;
  setWindowTheme(theme: Appearance): void;
}
