import { thinkingLevels, type Call } from "../Shared/contracts";
import { fileBytes } from "../../Runtime/Storage/StorageRoot";

export class IPCInputError extends Error {}

type Check = (value: unknown, path: string) => void;

const fail = (path: string, expected: string): never => { throw new IPCInputError(`Invalid desktop request: ${path} must be ${expected}`); };

const str = (max = 4096): Check => (value, path) => {
  if (typeof value !== "string") fail(path, "text");
  if ((value as string).length > max) fail(path, `at most ${max} characters`);
};
const bool: Check = (value, path) => { if (typeof value !== "boolean") fail(path, "true or false"); };
const int = (min: number, max: number): Check => (value, path) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(path, `a whole number from ${min} to ${max}`);
};
const num: Check = (value, path) => { if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "a number"); };
const oneOf = (...values: readonly unknown[]): Check => (value, path) => { if (!values.includes(value)) fail(path, "one of " + values.join(", ")); };
const opt = (check: Check): Check => (value, path) => { if (value !== undefined) check(value, path); };
const nullable = (check: Check): Check => (value, path) => { if (value !== null) check(value, path); };
const arr = (check: Check, max: number): Check => (value, path) => {
  if (!Array.isArray(value) || value.length > max) fail(path, `a list of at most ${max} items`);
  (value as unknown[]).forEach((item, index) => check(item, `${path}[${index}]`));
};
const rec = (check: Check, max: number): Check => (value, path) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail(path, "an object");
  const entries = Object.entries(value as object);
  if (entries.length > max) fail(path, `at most ${max} entries`);
  for (const [key, item] of entries) { str(256)(key, path + " key"); check(item, `${path}.${key}`); }
};
const obj = (shape: Record<string, Check>): Check => (value, path) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail(path, "an object");
  for (const key of Object.keys(value as object)) if (!Object.hasOwn(shape, key)) fail(`${path}.${key}`, "absent");
  for (const [key, check] of Object.entries(shape)) check((value as Record<string, unknown>)[key], `${path}.${key}`);
};
const union = (...checks: Check[]): Check => (value, path) => {
  for (const check of checks) { try { check(value, path); return; } catch (error) { if (!(error instanceof IPCInputError)) throw error; } }
  fail(path, "a supported value");
};
const json = (max: number): Check => (value, path) => {
  let size: number;
  try { size = JSON.stringify(value ?? null).length; } catch { return fail(path, "plain data"); }
  if (size > max) fail(path, `at most ${max} bytes of data`);
};
const bytes = (max: number): Check => (value, path) => {
  if (!(value instanceof ArrayBuffer || ArrayBuffer.isView(value)) || value.byteLength > max) fail(path, `at most ${max} bytes`);
};
const none: Check = (value, path) => { if (value !== undefined && value !== null) obj({})(value, path); };

const id = str(512);
const name = str(512);
const longText = str(2_000_000);
const filePath = str(4096);
const secret = str(16_384);
const secretType = oneOf("account", "apiKey", "token");
const thinking = oneOf(...thinkingLevels);
const agentModel = obj({ provider: id, id });
const agentSelection = obj({ endpoint: str(2000), model: opt(agentModel), thinking: opt(str(20)), folder: opt(str(4096)) });
const model = obj({ provider: id, id, name, reasoning: bool, images: opt(bool), thinkingLevels: opt(arr(thinking, 10)) });
const attachment = obj({ id, name, mime: str(256), size: int(0, 1024 ** 3) });
const recurrence = union(
  obj({ type: oneOf("once"), fireAt: str(64) }),
  obj({ type: oneOf("interval"), seconds: int(1, 10 * 365 * 86400) }),
  obj({ type: oneOf("daily"), hour: int(0, 23), minute: int(0, 59), timeZone: str(128) }),
  obj({ type: oneOf("weekly"), hour: int(0, 23), minute: int(0, 59), timeZone: str(128), weekday: int(1, 7) }),
);
const schedule = obj({ id, name: str(1024), prompt: str(200_000), next: opt(num), interval: opt(num), recurrence: opt(recurrence), condition: opt(str(200_000)),
  deadline: opt(num), enabled: bool, model: opt(model), status: opt(str(1024)), readOnly: opt(bool) });
const policy = oneOf("ask", "allow", "block");
const args = json(4_000_000);

export const callInputs: { [K in Call]: Check } = {
  snapshot: none,
  preferences: obj({ appearance: opt(oneOf("system", "light", "dark")), locale: opt(str(64)), speechLocale: opt(str(64)), notifications: opt(bool),
    followUps: opt(bool), onboarding: opt(bool) }),
  providers: none,
  providerKey: obj({ provider: id, key: secret }),
  providerCustom: obj({ id: opt(id), name, url: str(2048), model: id, key: secret, reasoning: bool }),
  providerDiscover: obj({ id: opt(id), url: str(2048), key: secret }),
  providerRemove: obj({ provider: id }),
  providerLoginOpen: none,
  providerLoginCancel: none,
  providerLogin: obj({ provider: id }),
  providerRefresh: obj({ provider: id }),
  providerLogout: obj({ provider: id }),
  modelDefault: obj({ model }),
  conversation: obj({ id }),
  conversationChildren: obj({ id }),
  conversationClear: none,
  search: obj({ query: str(1000) }),
  send: obj({ id: opt(id), text: longText, temporary: bool, model: opt(model), thinking: opt(thinking), services: arr(id, 256), attachments: arr(attachment, 64), skill: opt(name), agent: opt(nullable(agentSelection)) }),
  rerun: obj({ id, entry: int(0, Number.MAX_SAFE_INTEGER), text: longText }),
  stop: obj({ id }),
  backgroundCancel: obj({ id, job: id }),
  cancelQueued: obj({ id, queued: id }),
  withdrawQueued: obj({ id }),
  retry: obj({ id }),
  rename: obj({ id, title: str(1024) }),
  favorite: obj({ id, value: bool }),
  remove: obj({ id, confirmed: opt(bool) }),
  confirmAnswer: obj({ id: int(1, Number.MAX_SAFE_INTEGER), value: bool }),
  fork: obj({ id, entry: opt(int(0, Number.MAX_SAFE_INTEGER)) }),
  conversationOptions: obj({ id, model: opt(model), thinking: opt(thinking), services: opt(arr(id, 256)) }),
  agents: none,
  agentAdd: obj({ name: str(100), address: str(2000) }),
  agentRemove: obj({ endpoint: str(2000) }),
  agentDefault: obj({ endpoint: nullable(str(2000)) }),
  agentDefaultModel: obj({ endpoint: str(2000), model: nullable(agentModel) }),
  agentRefresh: obj({ endpoint: opt(str(2000)) }),
  conversationAgent: obj({ id, endpoint: opt(nullable(str(2000))), model: opt(nullable(agentModel)), thinking: opt(nullable(str(20))) }),
  conversationRepositoryStatus: obj({ id, root: filePath }),
  conversationRepositoryDiff: obj({ id, root: filePath, path: filePath }),
  conversationRepositorySwitch: obj({ id, root: filePath, branch: str(1000) }),
  conversationExport: obj({ id }),
  conversationUsage: obj({ id }),
  conversationImport: none,
  conversationImportConfirm: obj({ token: id }),
  profileCreate: obj({ name, parent: opt(str(4096)) }),
  profileParent: none,
  profileDetail: obj({ id }),
  profileMove: obj({ id }),
  profileRemove: obj({ id }),
  profileOpen: none,
  profileLocate: opt(obj({ id })),
  startupStatus: none,
  profileSwitch: obj({ id }),
  profileRename: obj({ id: opt(id), name }),
  profileAllowConnections: obj({ id: opt(id), allowed: bool }),
  profileBackup: opt(obj({ id })),
  profileReveal: opt(obj({ id })),
  memory: obj({ name: oneOf("MEMORY.md", "SOUL.md"), value: opt(str(512 * 1024)), profile: opt(id) }),
  files: obj({ path: filePath, profile: opt(id) }),
  imageLoad: obj({ url: str(8192) }),
  fileExists: obj({ path: filePath, profile: opt(id) }),
  fileRead: obj({ path: filePath, profile: opt(id), excerpt: opt(bool) }),
  fileWrite: obj({ path: filePath, text: longText, profile: opt(id) }),
  fileRemove: obj({ path: filePath, profile: opt(id) }),
  fileSave: obj({ path: filePath, profile: opt(id) }),
  fileRename: obj({ path: filePath, name: str(255), profile: opt(id) }),
  fileThumbnail: obj({ path: filePath, profile: opt(id) }),
  fileOpen: obj({ path: filePath, profile: opt(id) }),
  fileReveal: obj({ path: filePath, profile: opt(id) }),
  fileWatch: union(none, obj({ path: filePath, profile: opt(id) })),
  conversationFiles: obj({ id }),
  mountAdd: none,
  mountRemove: obj({ name }),
  attachmentImport: obj({ path: str(32767), profileID: opt(id) }),
  attachmentPaste: obj({ name: str(1024), mime: str(256), bytes: bytes(fileBytes), profileID: opt(id) }),
  attachmentDiscard: obj({ id }),
  attachmentPreview: obj({ id }),
  skills: opt(obj({ profile: opt(id) })),
  skillRead: obj({ name, profile: opt(id) }),
  skillConflicts: opt(obj({ profile: opt(id) })),
  skillSelect: obj({ name, source: id, profile: opt(id) }),
  skillSave: obj({ original: opt(name), skill: obj({ name, description: str(16_384), instructions: str(524_288), services: arr(id, 256) }), profile: opt(id) }),
  skillCustomize: obj({ name, profile: opt(id) }),
  skillShare: obj({ name }),
  skillExport: obj({ name, profile: opt(id) }),
  skillImportConfirm: obj({ token: id, resolution: oneOf("add", "replace", "copy") }),
  skillImport: opt(obj({ profile: opt(id) })),
  skillRemove: obj({ name, profile: opt(id) }),
  stepDetail: obj({ conversation: id, step: id }),
  services: none,
  serviceSearch: obj({ query: str(500) }),
  serviceMCPConnect: obj({ id, signIn: opt(bool) }),
  serviceRename: obj({ id, name }),
  actionPolicies: none,
  actionPolicyEntries: obj({ service: opt(id) }),
  actionPolicy: obj({ builtIn: opt(bool), service: opt(id), action: opt(id), value: opt(union(policy, oneOf("inherit"))) }),
  canvasService: obj({ token: id, name, args }),
  canvasClose: obj({ token: id }),
  serviceKey: obj({ id, key: secret, username: opt(str(1024)) }),
  serviceAPICredential: obj({ id }),
  serviceConnectAPIAccount: obj({ id }),
  serviceOpen: obj({ id }),
  serviceInspect: obj({ id, conversation: opt(id) }),
  serviceWebsiteAccounts: obj({ id }),
  serviceSaveWebsiteAccount: obj({ id, destination: str(2048), name, username: str(1024), password: secret }),
  browserOpen: obj({ url: opt(str(8192)) }),
  visitedSites: none,
  websiteOpen: obj({ id: opt(id), url: str(8192), temporary: bool, model: opt(model), thinking: opt(thinking), services: arr(id, 256) }),
  serviceInvoke: obj({ id, action: name, args, conversation: opt(id), session: opt(obj({ id, label: str(1024), url: str(8192) })), pageUrl: opt(str(8192)) }),
  serviceImport: obj({ folder: opt(bool) }),
  serviceImportConfirm: obj({ token: id }),
  serviceConnectMCP: obj({ endpoint: str(2048), name: opt(name), transport: opt(oneOf("auto", "streamable-http", "sse")), replace: opt(id), revision: opt(id) }),
  serviceMCPAuthorization: obj({ id, clear: opt(bool) }),
  serviceExport: obj({ id }),
  serviceClearWebsiteData: obj({ id }),
  serviceRemove: obj({ id, conversation: opt(id) }),
  repositories: none,
  repositoryClone: obj({ origin: str(2048), token: secret, commit: opt(str(128)) }),
  repositoryList: none,
  repositoryDetails: obj({ id }),
  repositoryConflicts: none,
  repositoryResolve: obj({ service: id, repository: id }),
  repositoryExportLocal: none,
  repositorySetEnabled: obj({ id, enabled: bool, service: opt(id) }),
  repositorySync: obj({ id }),
  repositoryAdd: none,
  repositoryRemove: obj({ id }),
  secrets: none,
  secretAdd: obj({ key: str(128), type: secretType, domain: opt(str(255)), fields: rec(secret, 2) }),
  secretShow: obj({ id }),
  secretUpdate: obj({ id, fields: rec(secret, 64) }),
  secretMap: obj({ id, type: secretType, fields: rec(str(256), 2) }),
  secretAccess: obj({ id, consumer: str(500), value: union(policy, oneOf("inherit")) }),
  secretRemove: obj({ id }),
  schedules: none,
  scheduleSave: obj({ schedule }),
  scheduleRemove: obj({ id }),
  scheduleRun: obj({ id }),
  respond: obj({ id, answer: str(200_000) }),
  pagePreview: obj({ conversation: id, page: id, image: bool }),
  pageInspect: obj({ conversation: id, page: id }),
  respondForm: obj({ id, fields: rec(str(200_000), 64) }),
  requests: obj({ id }),
  openExternal: obj({ url: str(8192) }),
  notificationState: none,
  notificationSettings: none,
  memoryIntentShown: none,
  speechLanguages: none,
  speechStart: obj({ id: str(64), locale: str(64) }),
  speechFinish: obj({ id: str(64) }),
  speechCancel: obj({ id: str(64) }),
  logs: none,
  licenses: none,
};

export function validateCall(name: unknown, input: unknown): asserts name is Call {
  if (typeof name !== "string" || !Object.hasOwn(callInputs, name)) throw new IPCInputError("Unknown desktop operation");
  callInputs[name as Call](input, name);
}
