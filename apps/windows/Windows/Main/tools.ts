import { randomUUID } from "node:crypto";
import { mountedFilePath } from "../../Runtime/Storage/StorageRoot";
import type { Request, Service as ServiceView, SkillInvocation, UserForm } from "../Shared/contracts";
import { OxFunctionError } from "../../Runtime/VM/OxFunctionError";
import scheduleContracts from "../../../../packages/agent/src/functions/schedule/contracts.json" with { type: "json" };
import type { ScheduleToolInput, ScheduleToolName } from "../../Runtime/Schedules/Schedules";
import { scheduleFunctions } from "../../Runtime/Schedules/OxSchedules";
import type { Services } from "../../Runtime/Services/ServiceManager";
import { Actions } from "../../Runtime/VM/Actions";
import { ActionDenied } from "../../Runtime/Services/ActionPolicy";
import { userWaits } from "../../Runtime/VM/VirtualMachine";
import { repositoryFunctionNames, repositoryFunctions } from "../../Runtime/Services/Repository/OxRepositories";
import { ImagePreparer } from "../../Runtime/Files/ImageEncoding";
import { WebFetchClient } from "../../Runtime/Services/Web/PublicWeb/WebFetchClient";
import { webFunctions } from "../../Runtime/Services/Web/WebFunctions";
import { searchFunctions } from "../../Runtime/Services/OxSearch";
import { serviceFunctions } from "../../Runtime/Services/OxServices";
import { actionFunctions } from "../../Runtime/Services/OxActions";
import { browserExportFunctions } from "../../Runtime/Services/Native/NativeBrowserOperations";
import { importName } from "../../Runtime/Profile/ProfileRepository+Files";
import { providerFunctions } from "../../Runtime/ModelProviders/ProviderFunctions";
import { ConversationTool, type ExecuteCall, type ExecutorContext } from "../../Runtime/Conversations/ConversationTool";
import { AppFiles, type AppFileSources } from "../../Runtime/Files/AppFiles";
import { childOperations, type ChildConversations } from "../../Runtime/Conversations/ChildConversations";
import { conversationFunctions } from "../../Runtime/Conversations/Functions/ConversationFunctions";
import { userInputValues } from "../../Runtime/Conversations/UserInputRequest";
import { userFunctions } from "../../Runtime/Conversations/Functions/UserFunctions";
import { skillFunctions } from "../../Runtime/Skills/SkillFunctions";
import { Skills } from "../../Runtime/Skills/Skills";
import type { SkillSource } from "../../Runtime/Skills/SkillFiles";
import { visionFunctions } from "../../Runtime/Agent/VisionFunctions";
import { secretFunctions } from "../../Runtime/Credentials/SecretFunctions";
import type { SecretScope } from "../../Runtime/Credentials/SecretInputs";
import { agentFileSystemFunctions } from "../../Runtime/Files/AgentFileSystem";
import type { OxFunctionHandlers, OxFunctionHost } from "../../Runtime/VM/OxFunctionBridge";
import type { BackgroundRun } from "../../Runtime/Conversations/BackgroundExecutions";
import type { Providers } from "./providers";
import type { ProfileFiles, Session } from "../../Runtime/Durable/DurableProfileStore";
import { Log, errorText } from "../../Diagnostics/Logging";


export const skillOrigin = ({ owner }: SkillSource): SkillInvocation["source"] => owner.id === "system" ? "system" : owner.id === "user" ? "profile" : "repository";

export class Requests {
  readonly unattended = new Set<string>();
  private active = new Map<string, { request: Request; resolve: (answer: string) => void; reject: (error: Error) => void }>();
  private records = new Map<string, Request[]>();
  private forms = new Map<string, (values: unknown) => Promise<void>>();
  private listeners = new Map<string, Set<() => void>>();
  private logins = new Map<string, () => Promise<void>>();
  constructor(private emit: (request: Request) => void) {}

  history(key: string) { return this.records.get(key) ?? []; }

  pending(key: string, id?: string) {
    for (const { request } of this.active.values()) {
      if (request.conversation === key && (id === undefined || request.id === id)) return request;
    }
  }

  onPending(key: string, callback: () => void) {
    const listeners = this.listeners.get(key) ?? new Set();
    listeners.add(callback);
    this.listeners.set(key, listeners);
    if (this.pending(key)) callback();
    return () => {
      listeners.delete(callback);
      if (!listeners.size) this.listeners.delete(key);
    };
  }

  ask(input: Omit<Request, "id" | "time">, signal?: AbortSignal, opened?: (id: string) => void) {
    signal?.throwIfAborted();
    const request: Request = { ...input, id: randomUUID(), time: Date.now() };
    if (this.active.size >= 20) throw new Error("Too many pending requests");
    return new Promise<string>((resolve, reject) => {
      const stop = () => this.settle(request.id, "", new Error("Request cancelled"), (signal?.reason as Error | undefined)?.message === "timeout" ? "Timed out" : "Stopped");
      const expiry = this.unattended.has(input.conversation) && input.kind !== "handoff" && input.kind !== "login"
        ? setTimeout(() => this.settle(request.id, "", new Error("Request cancelled"), "Expired"), 180000) : undefined;
      const waiting = signal && userWaits.get(signal);
      waiting?.suspendTimeout();
      const finish = () => { clearTimeout(expiry); signal?.removeEventListener("abort", stop); waiting?.resumeTimeout(); };
      this.active.set(request.id, { request, resolve: answer => { finish(); resolve(answer); }, reject: error => { finish(); reject(error); } });
      this.records.set(input.conversation, [...this.history(input.conversation), request]);
      signal?.addEventListener("abort", stop, { once: true });
      opened?.(request.id);
      if (signal?.aborted) stop();
      else {
        this.emit(request);
        for (const listener of this.listeners.get(input.conversation) ?? []) listener();
      }
    });
  }

  private settle(id: string, answer: string, error?: Error, label = "Cancelled", extra: Partial<Request> = {}) {
    const entry = this.active.get(id);
    if (!entry) return false;
    this.active.delete(id);
    const status = error ? label : ["secret", "callback", "form"].includes(entry.request.kind) ? "Submitted" : answer;
    const request = { ...entry.request, ...extra, status, ...(entry.request.form ? { form: undefined } : {}) };
    this.records.set(request.conversation, this.history(request.conversation).map(item => item.id === id ? request : item));
    this.emit(request);
    if (error) entry.reject(error);
    else entry.resolve(answer);
    return true;
  }

  respond(id: string, answer: string) {
    if (this.active.get(id)?.request.kind === "handoff" && answer !== "Done" && answer !== "Cancel") throw new Error("Choose Done or Cancel.");
    const login = this.logins.get(id);
    if (login && answer === "Log in") { void login(); return; }
    if (login && answer !== "Cancel") throw new Error("Choose Log in or Dismiss.");
    if (answer === "Cancel") { this.settle(id, "", new Error("Request cancelled by the user")); return; }
    if (this.forms.has(id)) throw new Error("Fill in and submit the form.");
    this.answer(id, answer);
  }

  async askForm<T>(conversation: string, title: string, detail: string, form: UserForm,
    answer: (values: Record<string, string>, check: () => void) => Promise<T>, signal?: AbortSignal) {
    let request: string | undefined;
    let result: { value: T } | undefined;
    let saving = false;
    try {
      await this.ask({ conversation, title, detail, form, kind: "form" }, signal, id => {
        request = id;
        this.forms.set(id, async input => {
          if (saving) throw new Error("The form is being submitted.");
          const values = Object.fromEntries(userInputValues(form.fields, input));
          saving = true;
          try {
            const check = () => {
              signal?.throwIfAborted();
              if (!this.active.has(id)) throw new Error("This form has ended.");
            };
            result = { value: await answer(values, check) };
            const answers = form.fields.filter(field => field.kind === "text" && values[field.name]?.trim()).map(field => ({ label: field.label, value: values[field.name]!.trim().slice(0, 200) }));
            if (!this.settle(id, "Submitted", undefined, undefined, { answers })) throw new Error("This form has ended.");
          } finally { saving = false; }
        });
      });
      if (!result) throw new Error("The form did not contain an answer.");
      return result.value;
    } finally { if (request) this.forms.delete(request); }
  }

  async askLogin(conversation: string, service: ServiceView, connect: () => Promise<unknown>, signal?: AbortSignal) {
    const login = { domain: service.id.slice(service.id.indexOf(":") + 1), icon: service.icon, mcp: service.kind === "mcp" };
    let request: string | undefined;
    try {
      await this.ask({ conversation, title: service.name, detail: "", kind: "login", login }, signal, id => {
        request = id;
        this.logins.set(id, async () => {
          const entry = this.active.get(id);
          if (!entry || entry.request.login?.working) return;
          entry.request = { ...entry.request, login: { ...login, working: true } };
          this.records.set(conversation, this.history(conversation).map(item => item.id === id ? entry.request : item));
          this.emit(entry.request);
          try {
            await connect();
            this.settle(id, login.mcp ? "Authorized" : "You’re logged in");
          } catch (error) {
            Log.service.warning(`bridge.service.login failed domain=${service.id} error=${errorText(error)}`);
            this.settle(id, "", new Error("Login did not finish."), "Not logged in");
          }
        });
      });
    } catch (error) {
      signal?.throwIfAborted();
      Log.service.info(`bridge.service.login incomplete domain=${service.id}`);
      throw new OxFunctionError("handoff_incomplete", `Login did not finish: the user tapped Cancel or closed the login page, or sign-in did not complete. ${service.name} is still not signed in.`,
        "Tell the user login was not completed. Do not reopen login automatically; ask whether they want to try again, then inspect the service's login state before retrying.");
    } finally { if (request) this.logins.delete(request); }
  }

  submitForm(id: string, fields: unknown) {
    const submit = this.forms.get(id);
    if (!submit || !this.active.has(id)) throw new Error("This form has ended.");
    return submit(fields);
  }

  answer(id: string, answer: string) {
    if (!this.settle(id, answer)) throw new Error("This request has ended");
  }

  finishHandoff(id: string, status: "completed" | "cancelled") {
    if (this.active.get(id)?.request.kind === "handoff") {
      this.settle(id, status === "completed" ? "Done" : "Cancel", status === "cancelled" ? new Error("Browser interaction cancelled") : undefined);
    }
  }

  cancel(key?: string) {
    for (const [id, entry] of this.active) if (!key || key === entry.request.conversation) this.settle(id, "", new Error("Request cancelled"));
  }

}



export class WindowsTools {
  readonly repositoryFunctionNames = repositoryFunctionNames;
  private web: WebFetchClient;
  private current?: ConversationTool;
  private children?: ChildConversations;
  private readonly profileOnly = new Set([...Object.keys(scheduleContracts), ...repositoryFunctionNames, "ox.provider.save", "ox.provider.delete", "ox.skill.share", "ox.conversation.search", "ox.conversation.delete", ...childOperations.map(operation => `ox.conversation.${operation}`)]);
  private appRevisions = new Map<string, Map<string, string>>();
  readonly library: Skills;
  private localSecrets = new Map<string, { first?: number; scope: string }>();
  constructor(private catalog: Services, private requests: Requests, private providers: Providers, files: () => ProfileFiles,
    private mounts: () => { name: string; folder: string }[], private attach: (conversation: string, service: string, value: boolean,
      authorize?: () => Promise<void>, signal?: AbortSignal, verify?: () => void) => Promise<void>,
    private scheduleTool: (name: ScheduleToolName, input: ScheduleToolInput, conversation: string) => Promise<unknown>,
    private attachedServices: (conversation: string) => Promise<ReadonlySet<string>>,
    private login: (id: string) => Promise<unknown>, private app: Omit<AppFileSources, "providers" | "services">) {
    this.web = new WebFetchClient();
    this.library = new Skills(files, catalog);
  }

  ask(key: string, prompt: { kind: "approval" | "choice"; title: string; detail: string; choices: string[]; custom: boolean }, signal: AbortSignal) {
    return this.requests.ask({ conversation: key, ...prompt }, signal);
  }

  retireLocalSecrets(key: string, first?: number) {
    const existing = this.localSecrets.get(key);
    if (existing && (first === undefined || existing.first !== undefined && existing.first !== first)) {
      this.localSecrets.delete(key);
      this.catalog.secretInputs.clear(existing.scope);
    }
  }

  private secretScope(key: string, signal: AbortSignal): SecretScope {
    signal.throwIfAborted();
    const state = this.localSecrets.get(key) ?? { scope: randomUUID() };
    this.localSecrets.set(key, state);
    return { id: state.scope, check: () => {
      signal.throwIfAborted();
      if (this.localSecrets.get(key) !== state) throw new Error("The local turn has ended.");
    } };
  }

  async skills() {
    const { skills, conflicts } = await this.library.catalog();
    return { skills: skills.map(({ name, description }) => ({ name, description })), conflicts: conflicts.filter(conflict => !conflict.selected).map(conflict => conflict.name) };
  }

  async skill(name: string) {
    const skill = (await this.library.catalog()).skill(name);
    const services = skill.services.flatMap(domain => {
      try { return [this.catalog.resolveService(domain).view.id]; }
      catch (error) { Log.agent.warning(`Skills.services unavailable skill=${name} service=${domain} error=${errorText(error)}`); return []; }
    });
    return { name, description: skill.description, source: skillOrigin(skill), instructions: skill.instructions, services };
  }

  services() { return Promise.resolve(this.catalog.list()); }

  pendingRequest(conversation: string) { return this.requests.pending(conversation); }

  async approve(key: string, title: string, detail: string, args?: unknown, signal?: AbortSignal, always = false) {
    const answer = await this.requests.ask({ kind: "approval", title: Actions.label(title) ?? title, detail, args, conversation: key, choices: always ? ["Allow", "Always allow", "Deny"] : ["Allow", "Deny"] }, signal);
    if (answer === "Always allow" && always) return "always" as const;
    if (answer !== "Allow") throw new ActionDenied("The user denied this action");
  }

  private async attachWeb(conversation: string, service: string, purpose: string, signal?: AbortSignal) {
    const origin = await this.catalog.availableService(service);
    const domain = service.replace(/^device:/, "ios:").replace(/^(?:web|api|mcp):/, "");
    return this.attach(conversation, service, true, async () => {
      await this.catalog.approveBuiltIn("ox.service.attach:" + domain,
        (title, detail, args, _signal, always) => this.approve(conversation, title, detail, args, signal, always), purpose, { service });
      signal?.throwIfAborted();
      await this.catalog.availableService(service, origin);
    }, signal, () => { this.catalog.checkBuiltIn("ox.service.attach:" + domain); this.catalog.verifyService(service, origin); });
  }

  private folderGrant(path: string, requiresFile = false) {
    const grant = /^\/?mounts\/([^/]+)(?:\/(.*))?$/.exec(path);
    const folder = this.mounts().find(item => item.name === grant?.[1]);
    if (!folder || !grant || requiresFile && !grant[2]) throw new Error("Choose a path in a mounted folder.");
    return { folder, relative: grant[2] ?? "" };
  }

  private async mountedPath(folder: { name: string; folder: string }, relative: string) {
    if (!this.mounts().includes(folder)) throw new Error("The folder is no longer mounted.");
    const path = await mountedFilePath(folder.folder, relative);
    if (!this.mounts().includes(folder)) throw new Error("The folder is no longer mounted.");
    return path;
  }

  mountedFolder(path: string) {
    const { folder, relative } = this.folderGrant(path);
    return this.mountedPath(folder, relative);
  }

  get schema() { return this.tool.schema; }

  functionNames(temporary: boolean) {
    return this.tool.functionNames.filter(name => !temporary || !this.profileOnly.has(name));
  }

  browsing<T>(key: string, host: string, operation: () => Promise<T>) { return this.catalog.browserSessions.browsing(key, host, operation); }

  executor(execution: { key: string; session: Session; reference: { profileID: string; conversationID: number }; temporary: boolean; traced: ExecutorContext["traced"] }) {
    return this.tool.executor({ conversation: execution.key, session: execution.session, reference: execution.reference, temporary: execution.temporary, traced: execution.traced });
  }

  runInBackground(execution: { key: string; session: Session; reference: { profileID: string; conversationID: number }; temporary: boolean }, job: BackgroundRun, signal: AbortSignal) {
    const { key, session, reference, temporary } = execution;
    return this.tool.runInBackground({ conversation: key, session, reference, temporary }, job, signal);
  }

  runSnippet(execution: { key: string; session: Session; reference: { profileID: string; conversationID: number }; temporary: boolean }, source: string, signal: AbortSignal) {
    const { key, session, reference, temporary } = execution;
    return this.tool.runSnippet({ conversation: key, session, reference, temporary }, source, signal);
  }

  async image(address: string) {
    if (URL.parse(address)?.protocol !== "https:") throw new Error("The image address is invalid.");
    const { data, mimeType } = await this.web.attachment(address, randomUUID());
    if (!/^image\/(?:png|jpeg|gif|webp|avif|bmp)$/.test(mimeType)) throw new Error("The address is not an image.");
    const image = ImagePreparer.prepare(data, mimeType);
    return `data:${image.mimeType};base64,${Buffer.from(image.data).toString("base64")}`;
  }

  retire(key: string) {
    this.retireLocalSecrets(key);
    void this.current?.release(key).catch(error => Log.agent.error(`ConversationTool.release failed conversation=${key} error=${errorText(error)}`));
  }

  servicesChanged(key: string, services: readonly string[]) { this.catalog.setAttachedServices(key, services); }

  closeConversation(key: string) {
    this.requests.cancel(key);
    this.catalog.browserSessions.closeScope(key);
    this.catalog.removeAttachedServices(key);
    this.retire(key);
  }

  bindChildren(children: ChildConversations) {
    this.children = children;
    this.current = undefined;
  }

  private get history() {
    if (!this.children) throw new Error("Conversations are unavailable.");
    return this.children.conversations;
  }

  private get tool() {
    this.current ??= this.conversationTool(this.children);
    return this.current;
  }

  conversationTool(children?: ChildConversations) {
    const host = this.functionHost();
    const handlers: OxFunctionHandlers = {
      ...agentFileSystemFunctions(host, this.web),
      ...skillFunctions(host, this.library),
      ...searchFunctions(host),
      ...webFunctions(host, this.web),
      ...visionFunctions(host),
      ...browserExportFunctions(host),
      ...serviceFunctions(host),
      ...actionFunctions(host),
      ...userFunctions(host, this.providers.vault),
      ...secretFunctions(host, this.providers.vault),
      ...providerFunctions(host, this.providers, this.login),
      ...scheduleFunctions(host, this.scheduleTool),
      ...repositoryFunctions(host, path => this.mountedFolder(path), async (call, filename, data) => {
        const folder = `conversations/${call.reference.conversationID}/`;
        const name = await importName(filename, async candidate => !(await call.profile.command<{ file?: unknown }>({ action: "fileStat", path: folder + candidate, byPath: true })).file);
        call.signal.throwIfAborted();
        await call.profile.writeFile(data, folder + name);
        return "/" + folder + name;
      }),
      ...children ? conversationFunctions(host, children) : {},
    };
    return new ConversationTool({ handlers, services: this.catalog, grants: this.mounts, attached: this.attachedServices, profileOnly: this.profileOnly,
      appFiles: call => this.appFiles(call), skills: this.library, schedule: (conversation, job) => this.history.scheduleBackground(conversation, job) });
  }

  private appFiles(call: ExecuteCall) {
    if (!AppFiles.available(this.app.folder)) return undefined;
    const revisions = this.appRevisions.get(call.conversation) ?? new Map<string, string>();
    this.appRevisions.set(call.conversation, revisions);
    return new AppFiles({ ...this.app, providers: this.providers, services: this.catalog }, { temporary: call.temporary, revisions,
      approve: (action, purpose, args) => this.catalog.approveBuiltIn(action,
        (title, detail, values, _signal, always) => this.approve(call.conversation, title, detail, values, call.signal, always), purpose, args) });
  }

  private functionHost(): OxFunctionHost {
    return {
      services: this.catalog,
      approveBuiltIn: (action, call, purpose, args) => this.catalog.approveBuiltIn(action,
        (title, detail, values, _signal, always) => this.approve(call.conversation, title, detail, values, call.signal, always), purpose, args),
      confirm: (call, title, detail, args, signal, always) => this.approve(call.conversation, title, detail, args, signal ?? call.signal, always),
      attachService: (call, service, purpose) => this.attachWeb(call.conversation, service, purpose, call.signal),
      detachService: (call, service, verify) => this.attach(call.conversation, service, false, undefined, call.signal, verify),
      attachedServices: call => this.attachedServices(call.conversation),
      secretScope: call => Promise.resolve(this.secretScope(call.conversation, call.signal)),
      handoff: (call, purpose, finish, page) => {
        let requestId: string | undefined;
        void this.requests.ask({ conversation: call.conversation, kind: "handoff", title: "Continue in Ox Browser", detail: purpose, page,
          choices: ["Done"] }, call.signal, id => { requestId = id; }).then(
          answer => finish(answer === "Done" ? "completed" : "cancelled"), () => finish("cancelled"));
        return status => { if (requestId) this.requests.finishHandoff(requestId, status); };
      },
      receiveFiles: (call, files) => this.history.importRemoteMCPFiles(call.conversation, files),
      followUser: (call, intents) => this.history.followUser(call.conversation, intents),
      reportProgress: (call, message) => this.history.reportProgress(call.conversation, message),
      login: (call, service, connect) => this.requests.askLogin(call.conversation, service, connect, call.signal),
      choose: (call, title, detail, choices, custom = true) => this.requests.ask({ conversation: call.conversation, kind: "choice", title, detail, choices, custom }, call.signal),
      form: (call, title, detail, form, answer) => this.requests.askForm(call.conversation, title, detail, form, answer, call.signal),
    };
  }
}
