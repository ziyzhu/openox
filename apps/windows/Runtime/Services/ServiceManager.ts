import type { SkillSource } from "../Skills/SkillFiles";
import type { BrowserWindow } from "electron";
import { validateAgainstSchema } from "@openox/protocol/manifest";
import { repositoryServicePath } from "@openox/protocol/repository";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { Vault } from "../../Windows/Main/providers";
import type { MCPFileSource } from "../Files/ServiceFiles";
import { confined } from "../Storage/StorageRoot";
import type { ActionPolicy, Profile, Service, ServiceMatch, UserForm, WebSession } from "../../Windows/Shared/contracts";
import { SecretAttempt } from "../Credentials/SecretAttempt";
import { SecretInputs, type SecretInputReference, type SecretScope } from "../Credentials/SecretInputs";
import { APIServices } from "./API/APIService";
import { mcpFileCapabilities } from "./MCP/RemoteMCPResources";
import { RemoteMCPService } from "./MCP/RemoteMCPService";
import { NativeBrowserOperations, type BrowserOperationInput } from "./Native/NativeBrowserOperations";
import { NativeServiceOperations, type LocationService } from "./Native/NativeServiceOperations";
import type { FolderGrant } from "./Repository/MountedRepositoryStore";
import { Repository } from "./Repository/Repository";
import { repositoryCreateDirectory, repositoryEditFile, repositoryListFiles, repositoryReadFile, repositoryRemoveFile, repositoryStat,
  repositoryTransferFile, repositoryWriteFile } from "./Repository/Repository+Files";
import { LocalServices, type LocalSkillOptions, type ImportSource, type MCPServiceInput } from "./Repository/Repository+LocalServices";
import { RemoteRepositories } from "./Repository/Repository+Remote";
import { installedRepositories, repositoryConflicts, repositoryDetails, repositoryList, repositorySkills,
  resolveRepositoryConflict, setRepositoryEnabled } from "./Repository/Repository+Sources";
import { exportLocalRepository, exportRepository } from "./Repository/RepositoryExport";
import { repositoryProvenance, serviceDestination, webURL, type CredentialForm, type Permission, type ServiceCaller, type ServiceOrigin, type WebRoute, supportsConversation, supportsSessions } from "./Service";
import { ServiceApproval } from "./ServiceApproval";
import { exposedActions } from "./Web/ModelServiceContract";
import { ServiceInvocation } from "./ServiceInvocation";
import { ServiceSearchIndex } from "./Repository/ServiceSearchIndex";
import { resolveService, resolveServiceUpdate } from "./ServiceManager+Lookup";
import { validateDraft } from "./ServiceManager+Validation";
import { FrameActions } from "./ServiceOperations+Frames";
import { preferenceDomain, ServiceNames, type ServicePreferences } from "./ServicePreferences";
import type { BrowserFunction } from "./Web/BrowserFunctionCatalog";
import type { SaveDownload } from "./Web/BrowserDownloads";
import type { PresentHandoff } from "./Web/BrowserSession";
import { BrowserSessionStore } from "./Web/BrowserSessionStore";
import type { LoginCredential } from "./Web/LoginCapture";
import { noFileTransfer } from "./MCP/RemoteMCPAttachments";
import { ServiceWebsiteDataCoordinator } from "./Web/ServiceWebsiteDataCoordinator";
import { registrableWebsiteSite } from "./Web/WebsitePublicSuffixList";
import { ServiceAccess, serviceSessions, websiteCredentialDestination } from "./Web/ServiceAuthentication";
import { ServiceBrowsers } from "./Web/ServiceBrowserSession";
import { WebConversationContract } from "./Web/WebConversationContract";
import { WebsiteProviderError } from "./Web/WebConversationSupport";
import { WebConversations, type WebConversationOwner } from "./Web/WebConversation";
import { ServiceDebug } from "./ServiceDebug";
import { frameService } from "./Web/ServiceFrames";
import { searchLimit } from "./Web/WebSearch";

export { ServiceUnavailable, webURL } from "./Service";

export type LoginForm = (detail: string, form: UserForm, save: (values: Record<string, string>, check: () => void) => Promise<void>) => Promise<void>;

export class Services {
  private readonly repository: Repository;
  private readonly names: ServiceNames;
  private readonly approval: ServiceApproval;
  private readonly access = new ServiceAccess();
  private readonly mcp: RemoteMCPService;
  private readonly apis: APIServices;
  private readonly browsers: ServiceBrowsers;
  private readonly local: LocalServices;
  private readonly remotes: RemoteRepositories;
  private readonly native: NativeServiceOperations;
  private readonly invocation: ServiceInvocation;
  private readonly frames: FrameActions;
  private readonly browserOperations: NativeBrowserOperations;
  private readonly webConversations: WebConversations;
  readonly browserSessions: BrowserSessionStore;
  readonly secretInputs = new SecretInputs();
  readonly debug: ServiceDebug;
  private searchIndex?: { sources: unknown[]; index: ServiceSearchIndex };

  constructor(profile: Profile, owner: () => BrowserWindow | undefined, parentFolder: string, private readonly vault: Vault,
    private readonly log: (event: string, data?: object) => void, location: LocationService, openSignIn?: (url: URL) => Promise<void>,
    grants: () => readonly FolderGrant[] = () => [], nameChanged: (id: string, name: string) => void = () => {},
    saveDownload: SaveDownload = async () => { throw new Error("Downloads are unavailable."); }, openConversation: (id?: string) => void = () => {}) {
    this.repository = new Repository(profile.folder, grants, origin => this.retire(origin), log);
    this.names = new ServiceNames(this.repository, nameChanged, log);
    this.approval = new ServiceApproval(join(dirname(parentFolder), "policy.json"), this.repository, this.names);
    this.mcp = new RemoteMCPService(vault, this.repository, this.approval, this.names, openSignIn);
    this.apis = new APIServices(vault, this.repository, this.approval, this.names, this.secretInputs, owner, id => this.access.forget(id));
    this.browsers = new ServiceBrowsers(profile.id, owner, () => this.repository.origins().flatMap(({ view }) =>
      view.kind === "web" && view.url ? [{ domain: view.id.slice(4), name: this.names.name(view), url: view.url, icon: view.icon }] : []));
    this.debug = new ServiceDebug(this.browsers, origin => this.repository.current(origin.view.id) === origin);
    this.browserSessions = new BrowserSessionStore(() => this.browsers.page(), saveDownload);
    this.local = new LocalServices(this.repository, this.names, this.approval, this.mcp, () => this.list(), id => this.resetConnection(id));
    this.remotes = new RemoteRepositories(this.repository, vault, this.secretInputs);
    this.native = new NativeServiceOperations(parentFolder, profile.folder, this.repository.profileRoot, log, location, openConversation);
    this.invocation = new ServiceInvocation(this.repository, this.approval, this.names, this.access, this.browsers, log);
    this.frames = new FrameActions({ repository: this.repository, approval: this.approval, names: this.names, access: this.access, vault,
      secretInputs: this.secretInputs, pages: this.browserSessions, browsers: this.browsers, apis: this.apis, log });
    this.webConversations = new WebConversations(this.repository, this.browserSessions, this.frames);
    this.browserOperations = new NativeBrowserOperations(this.browserSessions, this.approval,
      attached => frameService(this.repository.origins(), attached), log);
  }

  async open() {
    await this.approval.open();
    await this.names.open();
    await this.remotes.recover();
    await this.local.migrate().catch(error => this.log("service.localRecovery", { outcome: "migration", message: String(error) }));
    await this.repository.reload();
    await this.native.restore();
  }

  private resetConnection(id: string) {
    this.access.forget(id);
    this.mcp.reset(id);
  }

  private retire(origin: ServiceOrigin) {
    this.apis.retire(origin);
    this.debug.retire(origin.view.id);
    this.webConversations.close({ service: origin.view.id });
    this.resetConnection(origin.view.id);
  }

  reload() { return this.repository.reload(); }

  list() {
    return this.repository.origins().map(({ view, userWritten, sourceDigest, repositoryID }) => ({ ...view, icon: view.icon ?? (view.kind === "mcp" ? this.mcp.icon(view.id) : undefined), actions: [...view.actions, ...this.mcp.tools(view.id)], name: this.names.name(view), local: userWritten, repository: repositoryID,
      revision: view.kind === "mcp" && userWritten ? sourceDigest : undefined,
      connected: view.kind === "web" ? this.access.has(view.id) : undefined }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  search(query: string): ServiceMatch[] {
    const services = this.list();
    const term = query.trim().toLowerCase();
    if (!term) return services.map(({ id }) => ({ id }));
    const sources = this.repository.origins().flatMap(origin => [origin, this.mcp.toolList(origin.view.id)]);
    if (!this.searchIndex || this.searchIndex.sources.length !== sources.length || sources.some((source, index) => source !== this.searchIndex!.sources[index]))
      this.searchIndex = { sources, index: new ServiceSearchIndex(this.repository.origins().map(({ view }) => ({ id: view.id, domain: view.id.slice(view.id.indexOf(":") + 1),
        name: view.name, description: view.description, actions: [...exposedActions(view.kind, view.actions), ...this.mcp.tools(view.id)] }))) };
    const { index } = this.searchIndex;
    const named = services.filter(service => service.name.toLowerCase().includes(term)).map(({ id }) => ({ id }));
    return [...named, ...index.search(query).filter(match => !named.some(({ id }) => id === match.id))];
  }

  connectMCP(id: string, signIn = false) { return this.mcp.activate(this.get(id), signIn); }

  serviceName(view: Service) { return this.names.name(view); }

  resolveServiceUpdate(domain: string) { return resolveServiceUpdate(this.repository, this.names, domain); }

  renameService(origin: ServiceOrigin, title: string, check?: () => void) {
    const name = title.trim();
    if (!name) throw new Error("Enter a service name.");
    return this.repository.exclusive(() => this.names.save(origin, name, check));
  }

  get(id: string) { return this.repository.get(id); }

  resolveService(domain: string) { return resolveService(this.repository, domain); }

  apiDestination(id: string) { return this.apis.destination(id); }

  async websiteAccounts(id: string) {
    const origin = this.get(id);
    await this.repository.requireAccess(origin);
    const destination = websiteCredentialDestination(origin);
    if (!destination) return null;
    const accounts = (await this.vault.serviceSecrets(id, destination)).filter(item => item.type === "account");
    return { destination, accounts };
  }

  async saveWebsiteAccount(id: string, expected: string, name: string, username: string, password: string, checkWorkspace: () => void) {
    const origin = this.get(id);
    const destination = websiteCredentialDestination(origin);
    if (!destination || destination !== expected) throw new Error("The service changed. Review the sign-in destination before saving this account.");
    if (!name || !username || !password || [name, username, password].some(value => typeof value !== "string" || value.length > 2000)) {
      throw new Error("Enter a display name, username, and password.");
    }
    await this.repository.requireAccess(origin);
    const key = "login." + randomUUID();
    await this.vault.saveServiceSecrets([{ key, serviceID: id, destination, displayName: name, fields: { username, password } }], () => {
      checkWorkspace();
      if (this.repository.current(id) !== origin) throw new Error("The service changed. Review the sign-in destination before saving this account.");
    });
  }

  configureAPICredentials(id: string, args: unknown, approve: Permission, form: CredentialForm, signal?: AbortSignal, login?: ServiceCaller["login"]) {
    return this.apis.configureCredentials(id, args, approve, form, signal, undefined, login);
  }

  async apiCredentialInfo(id: string) {
    const origin = await this.repository.available(id);
    if (origin.view.kind === "mcp") return this.mcp.credentialInfo(origin);
    return this.apis.credentialInfo(origin);
  }

  connectAPIAccount(id: string, check: () => void) { return this.apis.connectAccount(id, check); }

  cancelAPIOperations() {
    this.apis.interrupt();
    this.remotes.interrupt();
  }

  async invalidServiceSummaries(attached: ReadonlySet<string>, kind?: string) {
    const rows = await Promise.all(this.repository.invalidServices.filter(item => !kind || item.kind === kind).map(async item => {
      try { if (item.mountedRepository) await this.repository.requireGrant(item.mountedRepository); }
      catch { return; }
      if (!this.repository.invalidServices.includes(item)) return;
      const { id, domain, name, repositoryID, validationError } = item;
      return { domain, name: this.names.preferred(domain, name), kind: item.kind, repository: repositoryID, repositoryProvenance: repositoryProvenance(item),
        manifestPath: `repositories/${repositoryID}/${repositoryServicePath(id)}/service.json`, validationError,
        login: "unknown", attached: attached.has(id) };
    }));
    return rows.filter(item => item !== undefined);
  }

  async serviceSummary(origin: ServiceOrigin, attached: ReadonlySet<string>, includeSource = false) {
    const { view, manifest } = origin;
    const api = view.kind === "api" ? await this.apis.credentialState(origin) : undefined;
    const login = api ? api === "configured" ? "authorized" : api === "notConfigured" ? "notAuthorized" : "notRequired" :
      view.kind === "mcp" ? await this.mcp.authorization(view.id) ? "authorized" : "notRequired" :
      supportsSessions(origin) ?
        this.access.has(view.id) ? "signedIn" : "unknown" : "notRequired";
    await this.repository.available(view.id, origin);
    return { domain: manifest?.domain ?? view.id.replace(/^device:/, "ios:"), name: this.names.name(view), description: view.description,
      kind: view.kind === "device" ? "ios" : view.kind, login, attached: attached.has(view.id),
      ...(view.kind === "mcp" ? { endpoint: view.url, transport: view.transport ?? "auto", faviconUrl: origin.faviconUrl ?? null } : {}),
      ...(origin.repositoryID ? { repository: origin.userWritten && !includeSource ? "Local" : origin.repositoryID,
        repositoryProvenance: repositoryProvenance(origin),
        ...(includeSource && manifest ? { manifestPath: `repositories/${origin.repositoryID}/${repositoryServicePath(view.id)}/service.json` } : {}) } : {}) };
  }

  verifyService(id: string, expected: ServiceOrigin) { this.repository.verify(id, expected); }

  availableService(id: string, expected?: ServiceOrigin) { return this.repository.available(id, expected); }

  async inspect(domain: string, cursor: string | undefined, attached: ReadonlySet<string>) {
    const origin = this.resolveService(domain);
    await this.repository.requireAccess(origin);
    const { view, manifest, deviceActions } = origin;
    let actions = exposedActions(view.kind, [...(manifest?.actions ?? deviceActions ?? [])]);
    const standard: string[] = [];
    let files: { path: string; resources: boolean; skills: boolean } | undefined;
    if (view.kind === "api") {
      standard.push("credentialStatus");
      const auth = manifest?.auth;
      if (auth && !Array.isArray(auth) && auth.type !== "none") standard.push("configureCredentials");
    }
    if (manifest && view.kind === "web") {
      if (actions.some(action => action.id === "login") && actions.some(action => action.id === "listSessions")) standard.push("listSessions", "login");
      const search = actions.find(action => action.id === "search");
      if (search) try { searchLimit(search, manifest.$defs ?? {}); standard.push("search"); }
      catch (error) { Log.service.warning(`Service.search nonstandard service=${view.id} error=${errorText(error)}`); }
    }
    const mcp = view.kind === "mcp" ? this.mcp.client(view.id) : undefined;
    if (view.kind === "mcp") {
      if (!mcp) throw new Error("Connect this MCP service before discovering its tools. Use its standard authorize action.");
      standard.push("connectionStatus", "authorize");
      const client = await mcp;
      const { resources, skills } = mcpFileCapabilities(client);
      if (resources || skills) files = { path: `services/${preferenceDomain(view)}/`, resources, skills };
      const tools = await this.mcp.listTools(view.id, client);
      actions = tools.map(tool => ({ id: tool.name, label: tool.title ?? tool.name, description: tool.description,
        inputSchema: tool.inputSchema, outputSchema: tool.outputSchema ?? {}, requireApproval: true, requireAuth: false }));
    }
    const nonstandard = actions.filter(action => !standard.includes(action.id)).sort((a, b) => a.id.localeCompare(b.id));
    const qualified = (id: string) => view.id.replace(/^device:/, "ios:") + ":" + id;
    const start = cursor ? nonstandard.findIndex(action => qualified(action.id) === cursor) + 1 : 0;
    if (cursor && start === 0) throw new Error("Invalid or stale service inspection cursor.");
    const page = nonstandard.slice(start, start + 10);
    const schema = (value: object) => Object.keys(manifest?.$defs ?? {}).length ? { ...value, $defs: manifest!.$defs } : value;
    const webDestination = websiteCredentialDestination(origin);
    return { service: await this.serviceSummary(origin, attached),
      standardActions: standard, actions: Object.fromEntries(page.map(action => [action.id,
        { description: action.description ?? action.label, inputSchema: schema(action.inputSchema), outputSchema: schema(action.outputSchema),
          requireAuth: action.requireAuth, ...(action.requireApproval ? { requireApproval: true } : {}) }])),
      secrets: view.kind === "api" && manifest ? await this.vault.serviceSecrets(view.id, new URL(manifest.baseUrl).href) :
        webDestination ? (await this.vault.serviceSecrets(view.id, webDestination)).filter(item => item.type === "account") : [],
      ...(files ? { files } : {}),
      ...(Array.isArray(manifest?.auth) ? { auth: manifest.auth } : {}),
      ...(nonstandard.length > start + page.length ? { nextCursor: qualified(page.at(-1)!.id) } : {}) };
  }

  hasFileServices(attached: ReadonlySet<string>) { return this.repository.origins().some(origin => origin.view.kind === "mcp" && attached.has(origin.view.id)); }

  async fileServices(attached: ReadonlySet<string>): Promise<MCPFileSource[]> {
    const origins = this.repository.origins().filter(origin => origin.view.kind === "mcp" && attached.has(origin.view.id));
    const sources = await Promise.all(origins.map(async origin => {
      const use: MCPFileSource["use"] = (operation, signal) => this.mcp.useFiles(origin, operation, signal);
      const files = await use(async client => mcpFileCapabilities(client)).catch(error => {
        Log.service.warning(`ServiceFiles.connect failed service=${origin.view.id} error=${errorText(error)}`);
      });
      return files?.resources || files?.skills ? [{ domain: preferenceDomain(origin.view), use }] : [];
    }));
    return sources.flat().sort((a, b) => a.domain.localeCompare(b.domain));
  }

  openBrowser(url?: string) { this.browsers.openBrowser(url); }

  visitedSites() { return ServiceWebsiteDataCoordinator.visitedSites(this.browsers.partition()); }

  async inspectService(id: string, conversation?: string) {
    const origin = this.get(id);
    await this.repository.requireAccess(origin);
    const { view, manifest } = origin;
    if (!view.url || view.kind !== "web") throw new Error("This service has no page to inspect.");
    const page = conversation && manifest && this.browserSessions.pageOf(conversation, manifest.domain);
    if (page) page.inspect();
    else this.browsers.openInspection(webURL(view.url));
    Log.webView.info(`ServicePageInspector.show domain=${id} live=${!!page}`);
  }

  async openService(id: string) {
    const origin = this.get(id);
    await this.repository.requireAccess(origin);
    const { view, manifest } = origin;
    if (!view.url || view.kind !== "web") throw new Error("This service has no browser sign-in page");
    const start = manifest?.actions.find(action => action.id === "login")?.baseUrl ?? view.url;
    const confirmation = manifest?.actions.some(action => action.id === "listSessions") ? undefined :
      { name: () => this.names.name(view), confirmed: () => this.access.confirm(id) };
    this.browsers.openSignIn(webURL(start), confirmation);
  }

  browserExport(owner: string, action: "pdf" | "screenshot", pageId: string, purpose: string, approve: Permission, signal: AbortSignal) {
    return this.browserOperations.export(owner, action, pageId, purpose, approve, signal);
  }

  browserOperation(owner: string, action: Exclude<BrowserFunction, "pdf" | "screenshot">, input: BrowserOperationInput,
    attached: ReadonlySet<string>, approve: Permission, signal: AbortSignal, present: PresentHandoff, form: LoginForm) {
    return this.browserOperations.operation(owner, action, input, attached, approve, signal, present, (service, captured) => this.offerToRemember(service, captured, form));
  }

  async clearWebsiteData(id: string) {
    const { view, manifest } = this.repository.get(id);
    if (view.kind !== "web" || !manifest) throw new Error("This service has no website data.");
    const site = registrableWebsiteSite(manifest.domain) ?? manifest.domain;
    this.browserSessions.closeSite(site);
    await this.browsers.clear(site);
    this.access.forget(id);
    Log.service.info(`Service.clearWebData done domain=${id} site=${site}`);
  }

  async pagePreview(owner: string, id: string, image: boolean) {
    const page = this.browserSessions.requirePage(owner, id);
    return { host: page.host, image: image ? await page.thumbnail() : undefined };
  }

  showLivePage(owner: string, id: string) { this.browserSessions.requirePage(owner, id).inspect(); }

  private async offerToRemember(service: string, captured: LoginCredential | undefined, form: LoginForm) {
    if (!captured) { Log.service.info(`Service.login remember skipped domain=${service} reason=nothing-captured`); return; }
    const { host, username, password } = captured;
    const within = (domain: string) => host === domain || host.endsWith("." + domain);
    const origin = this.repository.origins().filter(item => item.manifest && websiteCredentialDestination(item) && within(item.manifest.domain))
      .sort((a, b) => b.manifest!.domain.length - a.manifest!.domain.length)[0];
    const owner = origin?.view.id ?? "web:" + host;
    const destination = (origin && websiteCredentialDestination(origin)) ?? "https://" + host;
    const accounts = (await this.vault.serviceSecrets(owner, destination)).filter(item => item.type === "account");
    const fields = await Promise.all(accounts.map(async item => ({ key: item.key, values: await this.vault.secretFields(item.key) })));
    const existing = fields.find(item => item.values.username === username);
    const consumer = service + ":login";
    if (existing?.values.password === password) {
      await this.vault.setSecretAccess(existing.key, consumer, "allow");
      Log.service.info(`Service.login remember skipped domain=${service} reason=unchanged`);
      return;
    }
    const target = owner.split(":").at(-1)!;
    const key = existing?.key ?? `login.${target}.${randomUUID().slice(0, 8)}`;
    try {
      await form(`Remember this login for ${target}? Ox uses it only to sign in there.`, { fields: [
        { name: "username", label: "Username", kind: "text", prefill: username, contentType: "username" },
        { name: "password", label: "Password", kind: "secure", prefill: password, contentType: "password" },
      ] }, async (values, check) => {
        await this.vault.saveServiceSecrets([{ key, serviceID: owner, destination, displayName: values.username!, fields: { username: values.username!, password: values.password! } }], check);
        await this.vault.setSecretAccess(key, consumer, "allow");
      });
      Log.service.info(`Service.login remember saved domain=${service} owner=${owner} updated=${!!existing}`);
    } catch (error) { Log.service.info(`Service.login remember declined domain=${service} reason=${errorText(error)}`); }
  }

  callFrame(owner: string, id: string, actionID: string, input: Record<string, unknown>, frameId: string, selected: WebSession | undefined,
    attach: () => Promise<void>, attached: () => Promise<ReadonlySet<string>>, approve: Permission, signal: AbortSignal, scope?: SecretScope) {
    return this.frames.invoke(owner, id, actionID, input, frameId, selected, attach, attached, approve, signal, scope);
  }

  async call(id: string, actionID: string, args: unknown, approve: Permission, signal?: AbortSignal, route?: WebRoute, scope?: SecretScope, conversation?: string, caller: ServiceCaller = noFileTransfer): Promise<unknown> {
    const origin = this.get(id);
    const generation = this.mcp.generation(id);
    await this.repository.requireAccess(origin);
    const { view, manifest, path } = origin;
    if (view.kind === "api") {
      signal = this.apis.bind(signal);
      signal.throwIfAborted();
    }
    const references = SecretAttempt.references(args);
    if (references.length && (!scope || view.kind !== "api")) throw new Error("This action does not accept protected input references.");
    if (view.kind === "api" && actionID === "credentialStatus") return this.apis.credentialStatus(origin, args, approve);
    if ((route?.session || route?.pageUrl) && !supportsSessions(origin)) throw new Error("Session routing requires a web service with listSessions and login actions.");
    if (route?.session && manifest) serviceSessions([route.session], manifest.domain);
    if (route?.pageUrl && manifest) serviceDestination(route.pageUrl, manifest.domain);
    if (view.kind === "mcp") return this.mcp.perform(origin, actionID, args, approve, signal, generation, caller);
    const action = view.actions.find(item => item.id === actionID);
    if (!action) throw new Error("The service does not declare this action");
    if (actionID === WebConversationContract.actionID && supportsConversation(origin)) {
      return this.callConversation(origin, args, action.description, approve, signal, route, caller.owner ?? { kind: "client" });
    }
    const script = path && (view.kind === "api" || view.kind === "web" && actionID !== "login") ? await this.repository.exclusive(async () => {
      if (this.repository.current(id) !== origin) throw new Error("The service changed. Run the action again to review the current version.");
      return readFile(await confined(path, "actions.js"), "utf8");
    }) : undefined;
    const recorded = route?.session || route?.pageUrl ? { input: args, session: route.session, pageUrl: route.pageUrl } : args;
    const approved = await this.approval.approveService(origin, actionID, approve, action.description, recorded);
    await this.repository.requireAccess(origin);
    if (this.repository.current(id) !== origin) throw new Error("The service changed. Run the action again to review the current version.");
    signal?.throwIfAborted();
    if (view.kind === "device") return this.native.perform(origin, actionID, args, conversation, caller.choose);
    if (!manifest || !path) throw new Error("Missing action package");
    const definition = manifest.actions.find(action => action.id === actionID)!;
    const input = args ?? definition.defaultArgs ?? {};
    if (view.kind === "api") return this.apis.invoke(origin, actionID, input, script!, references, scope, signal!, approve, recorded, approved);
    const validation = validateAgainstSchema(definition.inputSchema, input, manifest.$defs);
    if (!validation.ok) throw new Error("Invalid action arguments. " + validation.errors.join(" "));
    if (actionID === "login") {
      await this.openService(id);
      return { status: "opened", message: "Complete sign-in in the service browser." };
    }
    return this.invocation.web(origin, actionID, input, script, route, supportsSessions(origin), approve, signal,
      () => this.call(id, "listSessions", {}, approve, signal, { pageUrl: route?.pageUrl }));
  }

  private async callConversation(origin: ServiceOrigin, args: unknown, description: string, approve: Permission, signal: AbortSignal | undefined,
    route: WebRoute | undefined, owner: WebConversationOwner) {
    const manifest = origin.manifest!;
    const input = args ?? {};
    WebConversationContract.validateInput(input, manifest);
    if ((input as { attachments?: unknown[] }).attachments?.length) throw new WebsiteProviderError("This caller cannot stage website attachments", "unsupportedInput");
    if (WebConversationContract.requiresApproval(input)) {
      await this.approval.approveService(origin, WebConversationContract.actionID, approve, description,
        route?.session || route?.pageUrl ? { input, session: route.session, pageUrl: route.pageUrl } : input);
    }
    await this.repository.requireAccess(origin);
    if (this.repository.current(origin.view.id) !== origin) throw new Error("The service changed. Run the action again to review the current version.");
    signal?.throwIfAborted();
    return this.webConversations.invoke(origin, input, owner, route, approve, signal ?? new AbortController().signal);
  }

  setAttachedServices(conversation: string, attached: readonly string[]) {
    this.webConversations.close({ owner: { kind: "conversation", id: conversation }, retained: new Set(attached) });
  }

  removeAttachedServices(conversation: string) { this.webConversations.close({ owner: { kind: "conversation", id: conversation } }); }

  closeWebConversations(owner: WebConversationOwner) { this.webConversations.close({ owner }); }

  policySelections() { return this.approval.selections(this.list()); }

  policyEntries(id?: string) { return id ? this.approval.serviceEntries(id, this.mcp.tools(id)) : this.approval.builtInEntries(); }

  async actionPolicy(id?: string, action?: string, value?: ActionPolicy | "inherit", builtIn = false) {
    if (builtIn) {
      if (value) await this.approval.setBuiltIn(action, value);
      return this.approval.builtInPolicy(action);
    }
    if (id && value && this.mcp.updating(id)) throw new Error("Wait for the MCP connection to finish updating.");
    return this.approval.actionPolicy(id, action, value);
  }

  approveBuiltIn(action: string, approve: Permission, purpose: string, args?: unknown) { return this.approval.approveBuiltIn(action, approve, purpose, args); }

  checkBuiltIn(action: string) { this.approval.checkBuiltIn(action); }

  actionPolicies() { return this.approval.configuration; }

  builtInPolicy(action: string) { return this.approval.builtIn(action); }

  servicePreferences() { return this.names.current; }

  replaceServicePreferences(next: ServicePreferences, check: () => void) { return this.names.replace(next, check); }

  async credential(id: string, key: string, username?: string, verify?: () => void) {
    const origin = this.get(id);
    if (origin.view.kind !== "api" && origin.view.kind !== "mcp") throw new Error("This service does not use an API credential");
    if (origin.view.kind === "mcp") {
      if (username !== undefined) throw new Error("This service does not accept a username.");
      return this.mcp.saveCredential(origin, key, verify);
    }
    return this.apis.saveCredential(origin, key, username);
  }

  mcpAuthorization(id: string, clear = false, verify?: () => void) { return this.mcp.authorization(id, clear, verify); }

  inspectPage(address: string, signal?: AbortSignal) { return this.browsers.inspectPage(address, signal); }

  validateDraft(raw: unknown, installer: string, expectedID?: string) { return validateDraft(raw, installer, expectedID); }

  validateLocal(domain: string, check?: () => void) { return this.local.validate(domain, check); }

  publishDraft(raw: unknown, installer: string, replace: boolean) { return this.local.publishDraft(raw, installer, replace); }

  mcpEndpoint(input: string) { return this.mcp.endpoint(input); }

  addMCP(input: MCPServiceInput, options?: { expected?: ServiceOrigin; check?: () => void }) {
    return this.local.addMCP(input, options);
  }

  prepareImport(path: string, folder: boolean, migrating = false) { return this.local.prepareImport(path, folder, migrating); }

  importService(source: ImportSource) { return this.local.importService(source); }

  exportService(id: string) { return this.local.exportService(id); }

  remove(id: string, options?: { expected?: ServiceOrigin; check?: () => void; disconnectRemoteMCP?: boolean }) { return this.local.remove(id, options); }

  refreshRepositoryGrants() { return this.repository.exclusive(() => this.repository.reload()); }

  repositories() { return installedRepositories(this.repository); }

  repositoryList() { return repositoryList(this.repository, () => this.remotes.syncing); }

  repositoryDetails(id: string) {
    const names = new Map(this.list().map(service => [service.id, service.name]));
    return repositoryDetails(this.repository, id, service => names.get(service));
  }

  saveLocalSkill(skill: SkillSource, options: LocalSkillOptions) { return this.local.saveSkill(skill, options); }

  deleteLocalSkill(name: string) { return this.local.deleteSkill(name); }

  repositorySkills() { return repositorySkills(this.repository); }

  repositoryListFiles(path: string, includeSize = false) { return repositoryListFiles(this.repository, path, includeSize); }

  repositoryReadFile(path: string, maximum?: number) { return repositoryReadFile(this.repository, path, maximum); }

  repositoryStat(path: string) { return repositoryStat(this.repository, path); }

  repositoryWriteFile(path: string, value: Uint8Array | string | ((prior: Buffer) => string), check?: () => void) {
    return repositoryWriteFile(this.repository, path, value, check);
  }

  repositoryEditFile(path: string, edits: { oldText: string; newText: string }[], check?: () => void) {
    return repositoryEditFile(this.repository, path, edits, check);
  }

  repositoryCreateDirectory(path: string, recursive: boolean, check: () => void) { return repositoryCreateDirectory(this.repository, path, recursive, check); }

  repositoryTransferFile(from: string, to: string, copy: boolean, check: () => void, signal?: AbortSignal) {
    return repositoryTransferFile(this.repository, from, to, copy, check, signal);
  }

  repositoryRemoveFile(path: string, recursive = false, check?: () => void) { return repositoryRemoveFile(this.repository, path, recursive, check); }

  exportRepository(name: string, requested: string[], skills: string[], check?: () => void) {
    return exportRepository(this.repository, name, requested, skills, check);
  }

  exportLocalRepository(check?: () => void) { return exportLocalRepository(this.repository, check); }

  setRepositoryEnabled(id: string, enabled: boolean, service?: string, check?: () => void) {
    return setRepositoryEnabled(this.repository, id, enabled, service, check);
  }

  repositoryConflicts(service?: string, compare?: boolean) { return repositoryConflicts(this.repository, service, compare); }

  resolveRepositoryConflict(service: string, repository: string, attached: ReadonlySet<string>, check?: () => void) {
    return resolveRepositoryConflict(this.repository, service, repository, attached, check);
  }

  repositoryToken(origin: URL, reference: SecretInputReference, scope: SecretScope) { return this.remotes.token(origin, reference, scope); }

  connectRepository(origin: URL, commit?: string, token?: string, signal?: AbortSignal, verify?: () => void, syncID?: string) {
    return this.remotes.connect(origin, commit, token, signal, verify, syncID);
  }

  addRepository(folder: string, verify?: () => void) { return this.remotes.add(folder, verify); }

  connectMountedRepository(folder: string, signal?: AbortSignal, mount?: string, verify?: () => void) {
    return this.remotes.connectMounted(folder, signal, mount, verify);
  }

  cloneRepository(origin: string, token: string) { return this.remotes.clone(origin, token); }

  syncRepository(id: string, signal?: AbortSignal, verify?: () => void) { return this.remotes.sync(id, signal, verify); }

  removeRepository(id: string, check?: () => void) { return this.remotes.remove(id, check); }

  close() {
    this.mcp.close();
    this.apis.close();
    this.remotes.close();
    this.secretInputs.close();
    this.webConversations.close({});
    this.browserSessions.closeScope();
    this.browsers.close();
    this.native.close();
  }
}
