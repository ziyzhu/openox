import { RemoteAgentDirectory, defaultRemoteAgentName } from "../../Runtime/Agent/Connection/RemoteAgentDirectory";
import { decodeRemoteGitStatus } from "../../Runtime/Agent/Connection/RemoteAgentBinding";
import { agentCommands } from "../../Runtime/RPC/AgentCommands";
import { app, clipboard, dialog, nativeImage, net, powerMonitor, shell, type BrowserWindow } from "electron";
import { MockLLMClient } from "../../Runtime/Agent/LLM/Providers/MockLLMClient";
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { appendFile, copyFile, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { hostname } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mediaType as mime } from "./media";
import { isAgentDownload, linkedFiles, messageFilePath, opensInApp } from "../Shared/files";
import { powershell, registry } from "../Shared/system";
import { exportAppleConversation, importApplePackage, type ImportedFile } from "../../Runtime/Profile/ConversationPackage";
import { LogFile } from "../../Diagnostics/LogFile";
import { ImagePreparer } from "../../Runtime/Files/ImageEncoding";
import { Log, errorText, errorType } from "../../Diagnostics/Logging";
import { modelChoice, Providers, Vault } from "./providers";
import { Conversations } from "../../Runtime/Conversations/ConversationManager";
import { DurableProfileStore, ProfileFiles, type FileRecord, type Session } from "../../Runtime/Durable/DurableProfileStore";
import type { JSONObject } from "../../Runtime/Durable/DurableRuntime";
import { ChildConversations } from "../../Runtime/Conversations/ChildConversations";
import { Services, webURL } from "../../Runtime/Services/ServiceManager";
import { expandedIntent, Schedules, type ScheduleToolInput, type ScheduleToolName } from "../../Runtime/Schedules/Schedules";
import { ProfileRPC, ProfileRPCError, reporting } from "../../Runtime/RPC/ProfileRPC";
import { ProfileMigrator } from "../../Runtime/Storage/ProfileMigrator";
import { copyProfile, removeMovedSource } from "../../Runtime/Storage/ProfileMigrator+Publication";
import { conversationCommands } from "../../Runtime/RPC/ConversationCommands";
import { serviceCommands } from "../../Runtime/RPC/ServiceCommands";
import { fileDownloadCommands } from "../../Runtime/RPC/FileDownloadCommands";
import { folderRepositoryCommands } from "../../Runtime/RPC/FolderRepositoryCommands";
import { ProfileCommands, profileCommands } from "../../Runtime/RPC/ProfileCommands";
import { vmCommands } from "../../Runtime/RPC/VMCommands";
import { ProfileServer } from "../../Runtime/ProfileServer";
import { ConnectionAccess } from "../../Platform/Models/ConnectionAccess";
import { ConnectionSettings } from "../../Platform/Models/ConnectionSettings";
import { Requests, WindowsTools } from "./tools";
import { localized } from "./localization";
import { AppLocale } from "../../Platform/Models/AppLocale";
import { AppRegion } from "../../Platform/Models/AppRegion";
import { AppStateStore } from "../../Platform/Models/AppState";
import { type ConversationAttention } from "../../Runtime/Conversations/ConversationExecution";
import { ConversationInteractionGate } from "../../Runtime/Conversations/ConversationInteractionGate";
import { WindowsConversationFeedback } from "../../Runtime/Conversations/WindowsConversationExecution";
import { SpeechRecording } from "./speech";
import { SmokeFixtures } from "./smoke-fixtures";
import { proposeService, serviceHandlers, type ServiceHost } from "./service-handlers";
import { skillHandlers } from "./skill-handlers";
import { currentLocation as current, openPlace, places } from "./location";
import { applicationModelID, title, type Device, type Workspace } from "./workspace";
import { atomicWrite, confined, exists, inside, isUserFileName, jsonWrite, mountedFilePath, profilePath, readJson, readMountedFile, isMissing, fileBytes, validID, newID } from "../../Runtime/Storage/StorageRoot";
import { CanvasServiceCatalog } from "../../Runtime/Canvas/CanvasServiceCatalog";
import type { ImportProposal, AppEvent, Attachment, Call, Calls, Conversation, FileItem, FilePreview, ModelChoice, Preferences, Profile, ProfileSummary, Request, Snapshot, StartupFailure, StartupRecovery } from "../Shared/contracts";
import { plainText } from "../../Platform/Markdown/MarkdownBlock";
import { downloadName } from "../../Runtime/Files/FileSystemFunctions";

const excerptBytes = 8_192;
const location = { current, openPlace, places };

const attention = (request: Request): ConversationAttention => request.kind === "approval" ? "permissionNeeded" : request.kind === "login" ? "loginNeeded" : "inputNeeded";

type Journal = { active: string; profiles: Profile[]; preferences: Preferences; deviceID?: string };
type Draft = { attachment: Attachment; bytes?: Buffer; path?: string; profile: string };
const stagedBytes = 512 * 1024 * 1024;
type Resource = { data: Buffer; type: string; scope: Workspace; canvas: boolean; path?: string };
const fileItem = (file: FileRecord): FileItem => {
  const name = basename(file.path);
  return { name, path: file.path, kind: "file", size: file.size, mime: mime(name), modified: file.mtime };
};
type FileDownload = { scope: Workspace; localID?: string; name: string; size: number; bytes: Buffer };
const defaults: Preferences = { appearance: "system", locale: "system", speechLocale: "system", notifications: true, followUps: true, onboarding: false };
const plain = (kind: string) => /^(?:text\/|application\/json)/.test(kind);
const profileVersion = ProfileMigrator.current;
const folderName = (name: string) => name.replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/[. ]+$/, "") || "Profile";
const startupCalls = new Set<Call>(["startupStatus", "profileCreate", "profileOpen", "profileSwitch", "profileLocate", "profileParent"]);

class ProfileUnavailable extends Error {
  constructor(readonly recovery: StartupRecovery, message: string) { super(message); }
}

const overlapsDirectory = (first: string, second: string) => inside(first, second) || inside(second, first);

export class DesktopHost {
  private journal!: Journal;
  private workspace!: Workspace;
  private startup: { kind: "ready" } | { kind: "failed"; failure: StartupFailure } = { kind: "ready" };
  private drafts = new Map<string, Draft>();
  private watched?: FSWatcher;
  private resourceURLs = new Map<string, Resource>();
  private resourceBytes = 0;
  private timer?: ReturnType<typeof setInterval>;
  private scheduling = Promise.resolve<unknown>(undefined);
  private switching?: Promise<Snapshot>;
  private profileOperation: "idle" | "running" = "idle";
  private profileParents = new Set<string>();
  private viewed?: { id: string; session: Promise<Session> };
  private closing = false;
  private logTail = Promise.resolve<unknown>(undefined);
  private get requests() { return this.workspace.requests; }
  private loginAbort?: { provider: string; controller: AbortController; page?: { code: string; url: string } };
  private scheduleAttention = new Map<string, () => void>();
  private confirmations = new Map<number, (value: boolean) => void>();
  private nextConfirmation = 0;
  private conversationProposal?: { token: string; scope: Workspace; source: Awaited<ReturnType<typeof importApplePackage>> };
  private serviceProposal?: { token: string; scope: Workspace; source: Awaited<ReturnType<Services["prepareImport"]>> };
  private profileFile: string;
  private readonly speech = new SpeechRecording((id, update) => this.emit({ type: "speech", id, ...update }));
  private readonly chatGPTVault: Vault;
  private selected?: string;
  private interactionGates = new Map<string, ConversationInteractionGate>();
  private readonly feedback: WindowsConversationFeedback;
  private selectionVersion = 0;

  private watchingPower = false;

  private watchPower() {
    if (this.watchingPower) return;
    this.watchingPower = true;
    powerMonitor.on("resume", () => { this.workspace?.conversations.agents?.reconnect("resume"); void AppRegion.shared.refresh(); });
    powerMonitor.on("unlock-screen", () => { this.workspace?.conversations.agents?.reconnect("unlock"); void AppRegion.shared.refresh(); });
    app.on("browser-window-blur", () => { for (const gate of this.interactionGates.values()) gate.notifyPending(); });
  }

  constructor(private root: string, private documents: string, private window: () => BrowserWindow | undefined,
    private emit: (event: AppEvent) => void, private smoke: boolean) {
    this.profileFile = join(root, "desktop.json");
    this.feedback = new WindowsConversationFeedback({
      isBackground: () => smoke ? SmokeFixtures.backgrounded(root) : !this.window()?.isFocused(),
      notificationsEnabled: () => this.journal.preferences.notifications,
      localize: text => localized(text, this.locale()),
      open: id => this.openFromNotification(id),
      showInApp: (id, title, body) => { if (id !== this.selected) this.emit({ type: "finished", profile: this.workspace.profile.id, id, title, body: body.slice(0, 600) }); },
      simulated: smoke,
    });
    this.chatGPTVault = new Vault(join(root, "chatgpt-account.json"), smoke);
  }

  async open() {
    await mkdir(this.root, { recursive: true });
    this.watchPower();
    this.journal = await this.readJournal();
    this.journal.preferences = { ...defaults, ...this.journal.preferences };
    await AppStateStore.shared.open(join(this.root, "state.json"));
    AppLocale.shared.configure(this.journal.preferences.locale, app.getLocale());
    AppRegion.shared.onChange = () => this.refreshServiceLocale();
    AppRegion.shared.start(app.getLocale(), this.smoke ? undefined : (url, init) => net.fetch(url, init));
    if (!this.journal.deviceID) {
      this.journal.deviceID = randomUUID();
      await jsonWrite(this.profileFile, this.journal);
    }
    let current = this.journal.profiles.find(item => item.id === this.journal.active);
    if (!current) {
      try { current = await this.firstProfile(); }
      catch (error) {
        Log.app.error(`RootView.startup firstProfile error=${errorText(error)}`);
        this.fail(new Error(`Ox couldn’t make a Profile folder in ${this.documents}. Make sure that folder can be changed, then select Try Again, or open a Profile folder from somewhere else.`));
        return;
      }
      this.journal.profiles.push(current);
      this.journal.active = current.id;
      await jsonWrite(this.profileFile, this.journal);
    }
    await this.start(current);
  }

  private async readJournal() {
    const empty: Journal = { active: "", profiles: [], preferences: defaults };
    try { return await readJson<Journal>(this.profileFile, empty); }
    catch (error) {
      const aside = this.profileFile + ".unreadable-" + Date.now();
      await rename(this.profileFile, aside);
      Log.app.error(`RootView.startup unreadableJournal moved=${basename(aside)} error=${errorText(error)}`);
      return empty;
    }
  }

  private fail(error: unknown, profile?: Profile) {
    const recovery = error instanceof ProfileUnavailable ? error.recovery : "manual";
    this.startup = { kind: "failed", failure: { recovery, message: errorText(error), profile: profile && { id: profile.id, name: profile.name },
      profiles: this.journal.profiles.filter(item => item.id !== profile?.id).map(({ id, name }) => ({ id, name })) } };
    Log.app.error(`RootView.startup failed profile=${profile?.id ?? "none"} recovery=${recovery} error=${errorText(error)}`);
  }

  private async start(profile: Profile) {
    let opened: Workspace;
    try { opened = await this.openWorkspace(profile); }
    catch (error) { this.fail(error, profile); return; }
    this.workspace = opened;
    await rm(this.stagingDirectory, { recursive: true, force: true }).catch(error => Log.session.warning(`FileImporter.clean error=${errorText(error)}`));
    try { await opened.conversations.restore(); }
    catch (error) {
      await this.discard(opened);
      this.workspace = undefined!;
      this.fail(error, profile);
      return;
    }
    if (!this.closing) opened.connectionAccess.reconcile();
    this.started();
  }

  private async discard(scope: Workspace) {
    scope.requests.cancel();
    scope.connectionAccess.stop();
    scope.services.close();
    await scope.conversations.close().catch(error => Log.app.error(`RootView.profile discard error=${errorText(error)}`));
  }

  private started() {
    LogFile.shared.activate(this.workspace.profile.folder);
    this.startup = { kind: "ready" };
    this.timer ??= setInterval(() => { void this.tick().catch(error => this.error(error)); }, 15000);
    this.log("desktop.started", { platform: process.platform, version: app.getVersion() });
  }

  private async retryStartup() {
    await this.open();
    if (this.startup.kind === "failed") throw new Error(this.startup.failure.message);
    return this.snapshot();
  }

  private log(event: string, data?: object) {
    const file = this.workspace?.paths.logs ?? join(this.root, "desktop.log");
    const line = JSON.stringify({ date: new Date().toISOString(), event, ...data }) + "\n";
    this.logTail = this.logTail.catch(() => {}).then(async () => {
      const stat = await exists(file);
      if (stat && stat.size > 4 * 1024 * 1024) {
        await rm(file + ".1", { force: true });
        await rename(file, file + ".1");
      }
      await appendFile(file, line, { mode: 0o600 });
    });
    void this.logTail.catch(() => {});
  }

  private error(error: unknown) {
    this.log("desktop.error", { errorType: errorType(error) });
    this.emit({ type: "notice", text: errorText(error), error: true });
  }

  private async exclusiveProfile<T>(operation: () => Promise<T>) {
    if (this.switching || this.profileOperation === "running") throw new Error("A Profile operation is already in progress");
    this.profileOperation = "running";
    try { return await operation(); }
    finally {
      this.profileOperation = "idle";
      this.emit({ type: "profileProgress" });
    }
  }

  private registeredProfile(id?: string) {
    const profile = this.journal.profiles.find(item => item.id === (id ?? this.workspace.profile.id));
    if (!profile) throw new Error("Profile unavailable");
    return profile;
  }

  private defaultAgentName(profile: Profile) {
    if (profile.id === this.workspace?.profile.id) {
      const { agents } = this.workspace.conversations;
      return agents.defaultEndpoint && agents.displayName(agents.defaultEndpoint);
    }
    try { return defaultRemoteAgentName(join(profile.folder, ".ox")); } catch { return undefined; }
  }

  private profileLocation(profile: Profile): ProfileSummary["location"] { return dirname(profile.folder) === this.documents ? "local" : "external"; }

  private async saveProfiles(profiles: Profile[]) {
    const journal = { ...this.journal, profiles };
    await jsonWrite(this.profileFile, journal);
    this.journal = journal;
  }

  private async profileConfiguration(profile: Profile) {
    const config = await readJson<{ id: string; version: string } | undefined>(await confined(profile.folder, ".ox/profile.json"), undefined);
    if (config?.id.toUpperCase() !== profile.id.toUpperCase()) throw new Error("The Profile folder could not be identified");
    return config;
  }

  private async profileContents(id?: string) {
    const { profile, conversations } = this.workspace;
    if (!id || id === profile.id) return { active: true, files: conversations.files, runtime: conversations.normal.runtime };
    const target = this.registeredProfile(id);
    if (this.viewed?.id !== id) {
      await this.closeViewed();
      const opening = (async () => {
        const { version } = await this.profileConfiguration(target);
        if (ProfileMigrator.state(version) !== "current") throw new Error("Use this Profile to update it first.");
        return DurableProfileStore.open(await realpath(target.folder), target.id, path => this.trash(path));
      })();
      const viewed = { id, session: opening };
      this.viewed = viewed;
      void opening.catch(() => { if (this.viewed === viewed) this.viewed = undefined; });
    }
    const { runtime } = await this.viewed!.session;
    return { active: false, files: new ProfileFiles(runtime), runtime };
  }

  private async closeViewed() {
    const viewed = this.viewed;
    this.viewed = undefined;
    const session = await viewed?.session.catch(() => undefined);
    if (session) await DurableProfileStore.close(session);
  }

  private trash(path: string) { return this.smoke ? rm(path, { recursive: true, force: true }) : shell.trashItem(path); }

  private async copyProfile(profile: Profile, target: string) {
    await (await this.profileContents(profile.id)).runtime.command({ action: "profileExportCheck" });
    let reported = 0;
    return copyProfile(profile.folder, target, value => {
      if (value < 1 && value - reported < 0.01) return;
      reported = value;
      this.emit({ type: "profileProgress", value });
    });
  }

  private async moveProfile(profile: Profile) {
    const parent = await this.chooseFolder("Move Profile");
    if (!parent) return null;
    if (this.journal.profiles.some(item => inside(item.folder, parent)) || inside(this.root, parent)) throw new Error("Choose a location outside your Profile folders.");
    const active = profile.id === this.workspace.profile.id;
    if (active && await this.workspace.conversations.busy()) throw new Error("Stop active conversations before moving this Profile");
    const moved = { ...profile, folder: join(parent, folderName(profile.name)) };
    const inventory = await this.copyProfile(profile, moved.folder);
    await this.closeViewed();
    if (active) await this.switchProfile(moved, true);
    else await this.saveProfiles(this.journal.profiles.map(item => item.id === profile.id ? moved : item));
    Log.app.info(`StorageRoot.move copied id=${profile.id} originalRetained=true`);
    this.emit({ type: "profileProgress" });
    if (await this.confirm("Remove the original folder?", `Ox is now using the verified copy. Remove the original folder from ${basename(dirname(profile.folder))} to finish the move, or keep both copies.`, "Remove Original", "Keep Both Copies")) {
      await removeMovedSource(profile.folder, inventory, path => this.trash(path)).catch(error => {
        throw new Error("The Profile is at its new location, but the original folder was kept. " + errorText(error));
      });
    }
    return this.snapshot();
  }

  private async removeProfile(profile: Profile) {
    const external = this.profileLocation(profile) === "external";
    if (!await this.confirm(`${external ? "Close" : "Delete"} ${profile.name}?`, external
      ? "This closes the Profile in Ox. Its folder and contents stay where they are."
      : "This removes it from this PC — conversations, files, voice and memory. The folder moves to the Recycle Bin.", external ? "Close Profile" : "Delete Profile")) return null;
    await this.closeViewed();
    if (profile.id === this.workspace.profile.id) {
      if (await this.workspace.conversations.busy()) throw new Error("Stop active conversations before removing this Profile");
      const others = this.journal.profiles.filter(item => item.id !== profile.id);
      const available = await Promise.all(others.map(item => exists(item.folder)));
      const next = others.find((_item, index) => available[index]);
      await this.switchProfile(next ?? await this.freshProfile(), !next);
    }
    if (!external && await exists(profile.folder)) await this.trash(profile.folder);
    await this.saveProfiles(this.journal.profiles.filter(item => item.id !== profile.id));
    if (!external) await rm(join(this.root, "profiles", profile.id), { recursive: true, force: true });
    Log.app.info(`StorageRoot.remove id=${profile.id} location=${this.profileLocation(profile)} remaining=${this.journal.profiles.length}`);
    return this.snapshot();
  }

  private async freshProfile() {
    for (let index = 1; ; index++) {
      const name = index === 1 ? "Personal" : `Personal ${index}`;
      if (!await exists(join(this.documents, name)) && !this.journal.profiles.some(item => item.name.toLowerCase() === name.toLowerCase())) return this.newProfile(name);
    }
  }

  private async newProfile(name: string, parent = this.documents) {
    const clean = title(name);
    if (!clean) throw new Error("Enter a Profile name");
    profilePath(clean);
    if (clean.startsWith(".") || clean.includes("/")) throw new Error("Enter a name without path separators");
    if (this.journal?.profiles.some(item => item.name.toLowerCase() === clean.toLowerCase())) throw new Error("A Profile already uses this name");
    const id = newID();
    const folder = join(parent, clean);
    if (await exists(folder)) throw new Error(`A Profile folder named “${clean}” already exists. Choose another name, or open that folder as an existing Profile.`);
    await mkdir(join(folder, ".ox"), { recursive: true });
    await jsonWrite(join(folder, ".ox", "profile.json"), { id, createdAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"), version: profileVersion });
    return { id, name: clean, folder };
  }

  private async firstProfile() {
    const folder = join(this.documents, "Personal");
    const config = await readJson<{ id?: string; version?: string } | undefined>(join(folder, ".ox", "profile.json"), undefined).catch(() => undefined);
    if (config?.id && validID(config.id) && config.version && ["current", "upgradable"].includes(ProfileMigrator.state(config.version))) return { id: config.id, name: "Personal", folder };
    return this.freshProfile();
  }

  private async openWorkspace(profile: Profile): Promise<Workspace> {
    const folder = await realpath(profile.folder).catch(error => {
      if (!isMissing(error)) throw error;
      throw new ProfileUnavailable("locateFolder", `Ox can’t reach the folder for “${profile.name}”. If it moved, locate it to reconnect.`);
    });
    const path = await confined(folder, ".ox/profile.json");
    const config = await readJson<{ id: string; version: string } & Record<string, unknown> | undefined>(path, undefined);
    if (!config || typeof config.id !== "string" || typeof config.version !== "string" || config.id.toUpperCase() !== profile.id.toUpperCase() || !validID(config.id)) {
      throw new Error("The Profile folder could not be identified");
    }
    const version = ProfileMigrator.state(config.version);
    if (version === "newer") throw new ProfileUnavailable("updateBuild", "This Profile was saved by a newer version of Ox. Update Ox to open it.");
    if (version === "needsApple") {
      throw new ProfileUnavailable("earlierPreview", `“${profile.name}” was saved by an older version of Ox. Open it once in Ox on iPhone, iPad or Mac to update it, then open it here.`);
    }
    if (version === "unknown") {
      throw new ProfileUnavailable("earlierPreview", `“${profile.name}” was created by an earlier Windows preview and can’t be opened. Create a new Profile or switch to another one.`);
    }
    if (version === "upgradable") {
      try { await ProfileMigrator.migrate(folder, config); }
      catch (error) { throw new ProfileUnavailable("manual", `Ox couldn’t update “${profile.name}” to the current format: ${errorText(error)}. Nothing was deleted.`); }
    }
    const deviceRoot = join(this.root, "profiles", profile.id);
    await mkdir(deviceRoot, { recursive: true });
    const sources = join(deviceRoot, "handoffs");
    await mkdir(sources, { recursive: true });
    const paths = { settings: join(deviceRoot, "windows.json"), logs: join(deviceRoot, "logs.jsonl") };
    const device = await readJson<Device>(paths.settings, { mounts: [] });
    if (device.mounts.some(mount => !mount.id)) {
      device.mounts = device.mounts.map(mount => mount.id ? mount : { ...mount, id: randomUUID() });
      await jsonWrite(paths.settings, device);
    }
    const protectedRoots = await this.protectedMountRoots(profile);
    device.mounts = device.mounts.filter(mount => !protectedRoots.some(root => overlapsDirectory(mount.folder, root)));
    const chatGPTFixture = this.smoke ? SmokeFixtures.chatGPT(this.root) : undefined;
    const providers = new Providers(deviceRoot, this.journal.deviceID!, this.smoke, chatGPTFixture, this.chatGPTVault);
    await providers.open();
    if (this.smoke) {
      device.selectedModel = modelChoice(providers.require({ provider: MockLLMClient.id, id: "mock" } as ModelChoice));
      await SmokeFixtures.verifyChatGPTTransport(this.root, deviceRoot, this.journal.deviceID!, chatGPTFixture!);
      await SmokeFixtures.verifyProfileMigration(this.root);
    }
    const services = new Services(profile, this.window, sources, providers.vault, (event, data) => this.log(event, data), location, this.smoke
      ? url => jsonWrite(join(this.root, "mcp-sign-in.json"), { url: url.href }) : undefined, () => device.mounts, (id, name) => {
      if (this.workspace?.services === services && !this.switching && !this.closing) this.emit({ type: "serviceName", profile: profile.id, id, name });
    }, (id, name, data) => conversations.saveDownload(id, name, data), id => this.openFromNotification(id));
    let conversations: Conversations;
    const requests = new Requests(value => {
      if (this.workspace?.requests !== requests) return;
      this.emit({ type: "request", value });
      if (!value.status) this.scheduleAttention.get(value.conversation)?.();
      this.attend(value);
    });
    const tools = new WindowsTools(services, requests, providers, () => conversations.files, () => device.mounts, async (id, service, attached, authorize, signal, verify) => {
      const current = await conversations.get(id);
      if (current.services.includes(service) === attached) return;
      await authorize?.();
      const scope = this.workspace;
      const check = () => {
        signal?.throwIfAborted();
        if (scope !== this.workspace || scope.requests !== requests || this.switching || this.closing) throw new Error("The service’s Profile changed.");
        verify?.();
      };
      check();
      const value = await conversations.changeService(id, service, attached, check);
      check();
      this.emitConversation(value);
    }, (name, input, id) => this.scheduleOp(scope => {
      if (scope.profile.id !== profile.id) throw new Error("The schedule’s Profile is no longer open.");
      return this.runScheduleTool(scope, name, input, id);
    }), async id => new Set((await conversations.get(id)).services), id => this.oauth(id), {
      folder: profile.folder,
      agents: () => conversations.agents,
      defaultModel: () => device.selectedModel,
      setDefaultModel: async model => {
        device.selectedModel = modelChoice(providers.require(model));
        await jsonWrite(paths.settings, device);
        if (this.workspace?.requests === requests) this.emit({ type: "defaultModel", model: device.selectedModel });
      },
      language: () => ({ selection: this.journal.preferences.locale, locale: this.journal.preferences.locale === "system" ? app.getLocale() : this.journal.preferences.locale }),
      setLanguage: async language => {
        this.journal.preferences = { ...this.journal.preferences, locale: language };
        await jsonWrite(this.profileFile, this.journal);
        this.applyLocale();
        this.emit({ type: "state", value: await this.snapshot() });
      },
      status: async () => ({
        app: { name: "Ox", version: app.getVersion(), platform: "windows", region: AppRegion.shared.region },
        profiles: { profiles: this.journal.profiles.map(item => ({ name: item.name, active: item.id === profile.id })) },
        notifications: { enabled: this.journal.preferences.notifications },
        connections: { allowConnections: this.workspace?.connectionAccess.allowsConnections ?? false },
      }),
    });
    conversations = new Conversations(profile, providers, tools, shell.trashItem, (value, complete) => {
      if (this.workspace?.requests === requests) this.emitConversation(value, complete);
    }, error => this.error(error), () => this.locale(), id => {
      if (this.workspace?.requests !== requests) return;
      this.interactionGates.delete(id);
      if (this.selected === id) this.selected = undefined;
      this.emit({ type: "removed", profile: profile.id, id });
    });
    const checkCurrent = () => {
      if (this.workspace?.requests !== requests || this.switching || this.closing) throw new Error("The conversation’s Profile changed.");
    };
    conversations.children = new ChildConversations(conversations, providers, services, () => device.selectedModel,
      key => tools.pendingRequest(key), checkCurrent, (event, detail) => this.log(event, detail));
    tools.bindChildren(conversations.children);
    let schedules: Schedules;
    try {
      await services.open();
      await conversations.open();
      schedules = new Schedules(conversations.normal.runtime, profile.id, "windows:" + this.journal.deviceID, join(deviceRoot, "schedule-models.json"));
      await schedules.open().catch(error => this.error(error));
      if (!this.smoke) {
        void conversations.warm().catch(error => console.warn("OpenOx warm-up:", error));
        void providers.warm().catch(error => console.warn("OpenOx warm-up:", error));
      }
    } catch (error) { services.close(); await conversations.close(); throw error; }
    const log = (event: string, detail?: object) => this.log(event, detail);
    const identity = () => ({ id: profile.id, name: profile.name });
    const check = (signal: AbortSignal) => {
      signal.throwIfAborted();
      if (this.switching || this.closing || this.workspace?.conversations !== conversations) throw new ProfileRPCError(-32000, "The Profile is no longer active.");
    };
    const conversationKey = async (conversationID: unknown, signal: AbortSignal) => {
      check(signal);
      const key = typeof conversationID === "string" ? conversations.keyForWireID(conversationID) : this.selected;
      if (!key || !await conversations.visible(key)) throw new ProfileRPCError(-32000, typeof conversationID === "string" ? `unknown conversation: ${conversationID}` : "no active conversation");
      return key;
    };
    const administration = new ProfileCommands(check);
    const rpc = new ProfileRPC(() => ({ implementation: { name: "Ox", version: app.getVersion(), build: "unknown" }, device: { name: hostname() }, profile: identity() }), {
      ...reporting(profileCommands(administration, {
        check,
        row: () => ({ ...identity(), location: this.profileLocation(profile), version: profileVersion, active: true }),
        memory: () => conversations.files.text("MEMORY.md"),
        busy: () => conversations.busy(),
        rename: async name => {
          await this.renameProfile(profile.id, name);
          this.emit({ type: "state", value: await this.snapshot() });
        },
        writeMemory: memory => conversations.files.write("MEMORY.md", memory),
      })),
      ...reporting(folderRepositoryCommands(administration, services, {
        grants: () => Promise.resolve(device.mounts.map(({ id, name }) => ({ id: id!, name }))),
        mount: async () => {
          const mount = await this.mountFolder();
          this.emit({ type: "state", value: await this.snapshot() });
          return mount && { id: mount.id!, name: mount.name };
        },
        unmount: async id => {
          const mount = device.mounts.find(item => item.id === id);
          if (!mount) throw new ProfileRPCError(-32000, "The folder is unavailable.");
          await this.unmountFolder(mount.name);
          this.emit({ type: "state", value: await this.snapshot() });
        },
        mountedFolder: path => tools.mountedFolder(path),
      })),
      ...reporting(agentCommands(conversations, check)),
      ...reporting(fileDownloadCommands({
        conversation: async (conversationID, signal) => conversations.get(await conversationKey(conversationID, signal)),
        available: async conversation => this.workspace?.conversations === conversations && await conversations.visible(conversation),
        read: async (conversation, path) => {
          if (/^\/?(?:repositories|mounts)\//.test(path)) return this.profileFileRead(path);
          const { session } = await conversations.session(conversation);
          return new ProfileFiles(session.runtime).bytes(path);
        },
      })),
      ...reporting(vmCommands(conversations, conversationKey, async (key, source, signal) => {
        check(signal);
        return tools.runSnippet(await conversations.session(key), source, signal);
      })),
      ...serviceCommands(services, {
        check,
        current: async () => this.selected && await conversations.visible(this.selected) ? conversations.get(this.selected) : undefined,
        attach: async (conversation, service) => this.emitConversation(await conversations.changeService(conversation, service, true, () => {})),
      }),
      ...conversationCommands(conversations, providers, requests, services, tools.library, {
        active: () => !this.switching && !this.closing && this.workspace?.conversations === conversations,
        selected: () => this.selected,
        selectedModel: () => device.selectedModel,
        select: id => {
          this.selectionVersion++;
          this.selected = id;
          this.emit({ type: "open", id });
        },
        send: (input, track) => this.send(input, undefined, track),
        attach: (name, data) => this.captureImage(name, Buffer.from(data)),
        changed: value => this.emitConversation(value),
        rerun: (id, entry, text) => this.rerun(id, entry, text),
      }),
    }, log);
    const debugLoopback = !app.isPackaged && process.env.OX_PROFILE_LOOPBACK === "1";
    let port = 9876;
    if (debugLoopback && process.env.OX_PROFILE_ENDPOINT) {
      try {
        const endpoint = new URL(process.env.OX_PROFILE_ENDPOINT);
        if (endpoint.protocol === "ws:" && endpoint.hostname === "127.0.0.1" && endpoint.port) port = Number(endpoint.port);
      } catch (error) { Log.app.warning(`ProfileServer.endpoint ignored value=${process.env.OX_PROFILE_ENDPOINT} error=${errorText(error)}`); }
    }
    const server = new ProfileServer(rpc, log, debugLoopback, port);
    const connectionAccess = new ConnectionAccess(this.connectionSettings(profile.id), server, log);
    await connectionAccess.load();
    return { profile, device, services, tools, providers, paths, conversations, schedules, requests, connectionAccess };
  }

  private applyLocale() {
    const before = AppLocale.shared.serviceLocale(AppRegion.shared.region);
    AppLocale.shared.configure(this.journal.preferences.locale, app.getLocale());
    if (before !== AppLocale.shared.serviceLocale(AppRegion.shared.region)) this.refreshServiceLocale();
  }

  private refreshServiceLocale() {
    const services = this.workspace?.services;
    if (services) void services.reload().catch(error => Log.service.error(`ServiceManager.refreshServices failed error=${errorText(error)}`));
  }

  private locale() {
    return this.journal.preferences.locale === "system" ? app.getLocale() : this.journal.preferences.locale;
  }

  private attend(request: Request) {
    if (request.conversation.startsWith("@")) return;
    const scope = this.workspace;
    let gate = this.interactionGates.get(request.conversation);
    if (!gate) {
      gate = new ConversationInteractionGate(request.conversation, () => scope.conversations.get(request.conversation).then(value => value.title, () => request.title), this.feedback);
      this.interactionGates.set(request.conversation, gate);
    }
    if (request.status) gate.clearAttentionNotification(request.id);
    else gate.announce(attention(request), request.id, () => scope.requests.pending(request.conversation, request.id) !== undefined);
  }

  private openFromNotification(id?: string) {
    const window = this.window();
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
    if (id) this.emit({ type: "open", id });
  }

  private async rerun(id: string, entry: number, text: string) {
    const scope = this.workspace;
    if (this.switching) throw new Error("Wait for the Profile to finish opening");
    if (!text.trim() || text.length > 200000) throw new Error("Enter a message");
    const value = await scope.conversations.rerun(id, entry, text, (session, target, temporary, files) => this.stageAttachments(session, target, temporary, files));
    if (scope === this.workspace && this.selected === id) this.selected = value.id;
    return value;
  }

  private async renameProfile(id: string, name: string) {
    const trimmed = title(name);
    if (!trimmed) throw new Error("Enter a Profile name");
    if (this.journal.profiles.some(profile => profile.id !== id && profile.name.toLowerCase() === trimmed.toLowerCase())) throw new Error(`A Profile named “${trimmed}” already exists. Choose a different name.`);
    await this.saveProfiles(this.journal.profiles.map(profile => profile.id === id ? { ...profile, name: trimmed } : profile));
    if (id === this.workspace.profile.id) this.workspace.profile.name = trimmed;
  }

  private async mountFolder() {
    const scope = this.workspace;
    const folder = await this.chooseFolder("Grant access to a folder");
    if (!folder) return undefined;
    const protectedRoots = await this.protectedMountRoots(scope.profile);
    if (scope !== this.workspace || this.switching || this.closing) throw new Error("The Profile changed while granting access to a folder.");
    if (protectedRoots.some(root => overlapsDirectory(folder, root))) throw new Error("Choose a folder outside the application and all registered Profiles");
    const device = scope.device;
    const existing = device.mounts.find(item => item.folder === folder);
    if (existing) return existing;
    const stem = basename(folder).replace(/[^\p{L}\p{N} _-]/gu, "").trim() || "Folder";
    let name = stem;
    for (let i = 2; device.mounts.some(item => item.name.toLowerCase() === name.toLowerCase()); i++) name = stem + " " + i;
    const mount = { name, folder, id: randomUUID() };
    device.mounts.push(mount);
    await this.saveDevice();
    return mount;
  }

  private async unmountFolder(name: string) {
    const scope = this.workspace;
    scope.device.mounts = scope.device.mounts.filter(item => item.name !== name);
    await this.saveDevice();
    await scope.services.refreshRepositoryGrants();
  }

  private emitConversation(value: Conversation, completed = false) {
    const profile = this.workspace.profile.id;
    this.emit({ type: "conversation", profile, value });
    if (!value.temporary && !value.id.startsWith("remote:")) {
      const { messages: _, ...summary } = value;
      this.emit({ type: "summary", profile, value: summary });
    }
    const answer = value.messages.findLast(message => message.role === "assistant" && message.text);
    if (!completed || !answer || value.temporary) return;
    this.feedback.notifyCompletion(value.id, value.title, plainText(answer.text) || localized("Your conversation finished while you were away.", this.locale()));
  }

  async snapshot(): Promise<Snapshot> {
    const scope = this.workspace;
    const [conversations, providers, profiles] = await Promise.all([scope.conversations.list(), scope.providers.list(), Promise.all(this.journal.profiles.map(async profile => ({
      ...profile, location: this.profileLocation(profile), state: await exists(profile.folder) ? "available" as const : "missing" as const, agent: this.defaultAgentName(profile),
    })))]);
    profiles.sort((a, b) => Number(b.id === scope.profile.id) - Number(a.id === scope.profile.id) || a.name.localeCompare(b.name));
    return { profiles, profile: scope.profile, conversations, providers,
      selectedModel: scope.device.selectedModel, preferences: this.journal.preferences, mounts: scope.device.mounts,
      allowsConnections: scope.connectionAccess.allowsConnections, memoryIntentDisplays: AppStateStore.shared.value.memoryIntentDisplays };
  }

  private async switchProfile(profile: Profile, add = false): Promise<Snapshot> {
    if (this.switching) throw new Error("A Profile is already opening");
    const task = (async () => {
      await this.scheduling;
      const old = this.workspace;
      if (old?.profile.id === profile.id && old.profile.folder === profile.folder) return this.snapshot();
      if (await old?.conversations.busy()) throw new Error("Stop active conversations before switching Profiles");
      old?.services.cancelAPIOperations();
      await old?.connectionAccess.flush();
      await this.closeViewed();
      const opened = await this.openWorkspace(profile);
      const previous = this.journal;
      const journal = { ...previous, active: profile.id,
        profiles: add ? [...previous.profiles.filter(item => item.id !== profile.id), profile] : previous.profiles };
      try {
        if (this.closing) throw new Error("OpenOx is closing.");
        await jsonWrite(this.profileFile, journal);
      }
      catch (error) { await this.discard(opened); throw error; }
      this.workspace = opened;
      this.journal = journal;
      try {
        if (this.smoke && profile.name === "Rollback check") throw new Error("Smoke restore failure");
        await opened.conversations.restore();
        if (this.closing) throw new Error("OpenOx is closing.");
      } catch (error) {
        this.workspace = old;
        this.journal = previous;
        await this.discard(opened);
        await jsonWrite(this.profileFile, previous).catch(failure => Log.app.error(`RootView.profile rollback error=${errorText(failure)}`));
        Log.app.error(`RootView.profile switch rolledBack to=${old?.profile.id ?? "none"} error=${errorText(error)}`);
        throw error;
      }
      this.loginAbort?.controller.abort(new Error("Profile changed during sign-in."));
      this.resourceURLs.clear();
      void this.watchFile(null);
      this.resourceBytes = 0;
      old?.requests.cancel();
      old?.connectionAccess.stop();
      this.serviceProposal = undefined;
      this.conversationProposal = undefined;
      this.selected = undefined;
      this.selectionVersion++;
      for (const id of this.drafts.keys()) this.forgetAttachment(id);
      try { opened.connectionAccess.reconcile(); }
      catch (error) { Log.app.error(`RootView.profile reconcile error=${errorText(error)}`); }
      if (old) await this.discard(old).catch(error => Log.app.error(`RootView.profile closePrevious error=${errorText(error)}`));
      if (this.startup.kind === "failed") this.started();
      else LogFile.shared.activate(opened.profile.folder);
      return this.snapshot();
    })();
    this.switching = task;
    try {
      const value = await task;
      this.switching = undefined;
      return value;
    } finally { if (this.switching === task) this.switching = undefined; }
  }

  private async saveDevice() { await jsonWrite(this.workspace.paths.settings, this.workspace.device); }

  private async protectedMountRoots(profile: Profile) {
    const paths = [this.root, profile.folder, ...this.journal.profiles.map(item => item.folder)];
    return [...new Set([...paths, ...await Promise.all(paths.map(path => realpath(path).catch(() => path)))])];
  }
  private rememberFile(data: Buffer, type: string, scope: Workspace, canvas = type === "text/html", path?: string) {
    if (scope !== this.workspace || this.switching || this.closing) throw new Error("The Profile changed while opening the file.");
    while (this.resourceURLs.size > 63 || this.resourceBytes + data.length > 96 * 1024 * 1024) {
      const first = this.resourceURLs.keys().next().value;
      if (!first) break;
      this.resourceBytes -= this.resourceURLs.get(first)!.data.length;
      this.resourceURLs.delete(first);
    }
    const id = randomUUID();
    this.resourceURLs.set(id, { data, type, scope, canvas, path });
    this.resourceBytes += data.length;
    return "ox-file://content/" + [id, ...path?.split("/").map(encodeURIComponent) ?? []].join("/");
  }

  async asset(url: string) {
    const [key = "", ...parts] = new URL(url).pathname.slice(1).split("/");
    const found = this.resourceURLs.get(key);
    const missing = () => new Response("File unavailable", { status: 404 });
    if (!found || found.scope !== this.workspace || this.switching || this.closing) return missing();
    const path = parts.map(decodeURIComponent).join("/");
    if (path !== (found.path ?? "")) {
      const type = mime(path);
      if (!found.path || !/^(?:image|audio|video)\//.test(type)) return missing();
      const bytes = await this.profileFileRead(path, found.scope).catch(() => undefined);
      return bytes ? new Response(new Uint8Array(bytes), { headers: { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'" } }) : missing();
    }
    const content = found.canvas ? CanvasServiceCatalog.script(key, found.data.toString("utf8")) : new Uint8Array(found.data);
    return new Response(content, { headers: { "Content-Type": found.type, "Access-Control-Allow-Origin": "ox-app://desktop", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": (found.canvas ? "sandbox allow-scripts; script-src 'unsafe-inline'; " : "sandbox; ") +
        "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob: ox-file:; font-src data:; media-src data: blob: ox-file:" } });
  }

  private capture(name: string, bytes: Buffer, kind = mime(name)) {
    if (bytes.length > fileBytes) throw new Error("Attachments must be 32 MB or smaller");
    if ([...this.drafts.values()].reduce((size, item) => size + (item.bytes?.length ?? 0), 0) + bytes.length > 96 * 1024 * 1024) throw new Error("Attachments exceed the desktop memory limit");
    const id = randomUUID();
    const label = basename(name.replace(/\\/g, "/")).replace(/[\x00-\x1f]/g, "").slice(0, 180) || "Attachment";
    const allowed = kind === mime(label) || /^(?:image\/(?:png|jpeg|gif|webp)|text\/plain)$/.test(kind) ? kind : mime(label);
    const attachment = { id, name: label, mime: allowed, size: bytes.length };
    this.drafts.set(id, { attachment, bytes, profile: this.workspace.profile.id });
    return attachment;
  }

  private async captureImage(name: string, bytes: Buffer, kind?: string) {
    const scope = this.workspace;
    const converted = bytes.length <= fileBytes ? await ImagePreparer.convert(name, bytes) : undefined;
    if (this.workspace !== scope || this.switching) throw new Error("The Profile changed while opening attachments.");
    return converted ? this.capture(name.replace(/\.[^.]+$/, ".jpg"), Buffer.from(converted.data), converted.mimeType) : this.capture(name, bytes, kind);
  }

  private get stagingDirectory() { return join(this.root, "staged-attachments"); }

  private forgetAttachment(id: string) {
    const path = this.drafts.get(id)?.path;
    this.drafts.delete(id);
    if (path) void rm(dirname(path), { recursive: true, force: true }).catch(error => Log.session.warning(`FileImporter.discard draft=${id} error=${errorText(error)}`));
  }

  private async attachFile(path: string, scope = this.workspace) {
    const checkProfile = () => { if (this.workspace !== scope || this.switching) throw new Error("The Profile changed while opening attachments."); };
    const stat = await exists(path);
    if (!stat?.isFile()) throw new Error("Only files can be attached.");
    const name = basename(path), kind = mime(path);
    const prepared = /^(?:image|text)\/|json|pdf/.test(kind);
    const limit = prepared ? fileBytes : stagedBytes;
    if (stat.size > limit) throw new Error(`${name} is too large. The limit is ${limit / 1024 / 1024} MB.`);
    if (stat.size <= fileBytes && !kind.startsWith("video/")) {
      const bytes = await readFile(path);
      checkProfile();
      return this.captureImage(name, bytes);
    }
    const id = randomUUID();
    const directory = join(this.stagingDirectory, id);
    const staged = join(directory, name);
    try {
      await mkdir(directory, { recursive: true });
      await copyFile(path, staged);
      checkProfile();
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    const attachment = { id, name, mime: kind, size: stat.size };
    this.drafts.set(id, { attachment, path: staged, profile: scope.profile.id });
    Log.session.info(`FileImporter.stage ready draft=${id} bytes=${stat.size}`);
    return attachment;
  }

  private async sentAttachment(session: Session, input: Attachment): Promise<Draft | undefined> {
    if (!/^(?:conversations\/\d+|artifacts)\/[^/]+$/.test(input.id)) return;
    const bytes = Buffer.from(await new ProfileFiles(session.runtime).bytes(input.id));
    return { attachment: { ...input, size: bytes.length }, bytes, profile: this.workspace.profile.id };
  }

  private async unusedName(session: Session, folder: string, name: string) {
    const files = new ProfileFiles(session.runtime);
    const suffix = extname(name), stem = name.slice(0, name.length - suffix.length);
    for (let copy = 1; copy < 100; copy++) {
      const path = folder + (copy === 1 ? name : `${stem} ${copy}${suffix}`);
      if (!await files.record(path)) return path;
    }
    return folder + randomUUID().slice(0, 8) + "-" + name;
  }

  private async stageAttachments(session: Session, id: number, temporary: boolean, items: Attachment[]) {
    const files: Attachment[] = [];
    const content: JSONObject[] = [];
    for (const input of items) {
      const captured = this.drafts.get(input.id) ?? await this.sentAttachment(session, input);
      if (!captured || captured.profile !== this.workspace.profile.id) throw new Error("This attachment is no longer available");
      const record = captured.attachment;
      const name = record.name.replace(/[\\/:*?"<>|]/g, "_").replace(/[. ]+$/, "") || "Attachment";
      const folder = temporary ? "artifacts/" : "conversations/" + id + "/";
      const path = record.id.startsWith(folder) ? record.id : await this.unusedName(session, folder, name);
      const receipt = await session.runtime.writeFile(captured.bytes ?? await readFile(captured.path!), path);
      const reference = receipt.reference as JSONObject | undefined;
      if (typeof reference?.oxAttachment !== "string") throw new Error("The attachment was saved without a file reference");
      files.push({ ...record, id: path });
      content.push({ type: "text", text: "[Attachment: /" + path + "]", ...reference });
    }
    return { files, content };
  }

  private async profileFileRead(path: string, scope = this.workspace) {
    if (/^\/?repositories\//.test(path)) return scope.services.repositoryReadFile(path, fileBytes);
    const mount = /^\/?mounts\/([^/]+)\/(.+)$/.exec(path);
    if (mount) {
      const entry = scope.device.mounts.find(item => item.name === mount[1]);
      if (!entry) throw new Error("The folder is no longer mounted");
      return readMountedFile(async () => {
        if (scope !== this.workspace || this.switching || this.closing || !scope.device.mounts.includes(entry)) throw new Error("The folder is no longer mounted.");
        const file = await mountedFilePath(entry.folder, mount[2]!);
        if (scope !== this.workspace || this.switching || this.closing || !scope.device.mounts.includes(entry)) throw new Error("The folder is no longer mounted.");
        return file;
      }, fileBytes);
    }
    return Buffer.from(await scope.conversations.files.bytes(profilePath(path)));
  }

  private fileContents(bytes: Buffer, path: string, scope: Workspace, canvas = !isAgentDownload(path), excerpt = false): FilePreview {
    if (scope !== this.workspace || this.switching || this.closing) throw new Error("The Profile changed while opening the file.");
    const kind = mime(path);
    if (kind === "text/html") return { url: this.rememberFile(bytes, kind, scope, canvas, canvas ? profilePath(path) : undefined), mime: kind, canvas };
    return plain(kind) ? { text: (excerpt ? bytes.subarray(0, excerptBytes) : bytes).toString("utf8"), mime: kind } : { url: this.rememberFile(bytes, kind, scope), mime: kind };
  }

  private async checkDownloadConversation(scope: Workspace, localID?: string) {
    const check = () => { if (this.workspace !== scope || this.switching || this.closing) throw new Error("The download belongs to a different or closed Profile."); };
    check();
    if (localID && !await scope.conversations.visible(localID)) throw new Error("The conversation is closed.");
    check();
  }

  private async profileDownload(path: string): Promise<FileDownload> {
    const scope = this.workspace;
    const name = profilePath(path);
    const localID = name.split("/")[1];
    await this.checkDownloadConversation(scope, localID);
    const file = await scope.conversations.files.record(name);
    if (!file) throw new Error("The downloaded file is unavailable.");
    const bytes = Buffer.from(await scope.conversations.normal.runtime.readFile(file));
    await this.checkDownloadConversation(scope, localID);
    return { scope, localID, name: basename(name), size: file.size, bytes };
  }

  private async downloadPreview({ name, size, bytes, scope, localID }: FileDownload): Promise<FilePreview> {
    const details = { name, size, mime: mime(name) };
    if (size > fileBytes) return { ...details, previewUnavailable: true };
    await this.checkDownloadConversation(scope, localID);
    return { ...details, ...this.fileContents(bytes, name, scope, false) };
  }

  private async saveDownload({ name, bytes, scope, localID }: FileDownload) {
    const target = this.smoke ? join(this.root, "agent-file-save") :
      (await dialog.showSaveDialog(this.window()!, { defaultPath: name, title: "Save a copy" })).filePath;
    if (!target) return false;
    await this.checkDownloadConversation(scope, localID);
    const stage = join(dirname(target), ".ox-write-" + randomUUID());
    const handle = await open(stage, "wx", 0o600);
    try {
      try {
        await handle.writeFile(bytes);
      } finally { await handle.close(); }
      await this.checkDownloadConversation(scope, localID);
      await rename(stage, target);
      return true;
    } finally { await rm(stage, { force: true }); }
  }

  private async inactiveFiles(id?: string) {
    const { active, files } = await this.profileContents(id);
    return active ? undefined : files;
  }

  private connectionSettings(id: string) { return new ConnectionSettings(join(this.root, "profiles", id, "connections.json")); }

  private async fileLocation(path: string, id?: string) {
    const scope = this.workspace;
    const target = profilePath(path);
    const grant = /^mounts\/([^/]+)\/(.+)$/.exec(target);
    if (grant) {
      const mount = (!id || id === scope.profile.id) && scope.device.mounts.find(item => item.name === grant[1]);
      if (!mount) throw new Error("The folder is no longer mounted");
      return mountedFilePath(mount.folder, grant[2]!);
    }
    if (target.startsWith("repositories/") || !target.split("/").every(isUserFileName)) return;
    const folder = id && id !== scope.profile.id ? this.registeredProfile(id).folder : scope.profile.folder;
    return confined(folder, target);
  }

  private async localFile(path: string, id?: string) {
    const location = isAgentDownload(path) ? undefined : await this.fileLocation(path, id);
    if (!location || !(await exists(location))?.isFile()) throw new Error("This file is not available as a file on this PC. Save a copy first.");
    return location;
  }

  private async conversationFiles(id: string) {
    const { conversations } = this.workspace;
    const conversation = await conversations.get(id);
    const items = new Map<string, FileItem>();
    const add = (item: FileItem) => { const key = item.path.toLowerCase(); if (!items.has(key)) items.set(key, item); };
    if (!conversation.temporary) for (const file of await conversations.files.list("conversations/" + id)) add(fileItem(file));
    for (const file of conversation.messages.flatMap(message => message.attachments ?? [])) {
      const record = file.deleted || conversation.temporary ? undefined : await conversations.files.record(file.id);
      add(record ? fileItem(record) : { name: file.name, path: file.id, kind: "file", size: file.size, mime: file.mime, deleted: file.deleted });
    }
    if (!conversation.temporary) for (const path of conversation.messages.flatMap(message => message.role === "assistant" ? linkedFiles(message.text) : [])) {
      const file = await conversations.files.record(messageFilePath(path, id)).catch(() => undefined);
      if (file) add(fileItem(file));
    }
    return [...items.values()].slice(0, 1000);
  }

  private async watchFile(target: { path: string; profile?: string } | null) {
    this.watched?.close();
    this.watched = undefined;
    const path = target && await this.fileLocation(target.path, target.profile);
    if (!target || !path) return;
    let timer: NodeJS.Timeout | undefined;
    const watcher = watch(dirname(path), (_event, name) => {
      if (name !== null && name !== basename(path)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { if (this.watched === watcher) this.emit({ type: "fileChanged", path: target.path }); }, 200);
    });
    watcher.on("error", error => Log.app.error(`ProfileFiles.watch name=${basename(path)} error=${errorText(error)}`));
    this.watched = watcher;
  }

  private async profileFiles(path: string, id?: string): Promise<FileItem[]> {
    const scope = this.workspace;
    const { active, files } = await this.profileContents(id);
    const root = profilePath(path);
    if (active && root === "mounts") return scope.device.mounts.map(item => ({ name: item.name, path: "mounts/" + item.name, kind: "directory", size: 0 }));
    if (active && /^repositories(?:\/|$)/.test(root)) return (await scope.services.repositoryListFiles(root, true)).map(entry =>
      ({ ...entry, path: root + "/" + entry.name, mime: mime(entry.name) }));
    const grant = /^mounts\/([^/]+)(?:\/(.*))?$/.exec(root);
    if (active && grant) {
      const mount = scope.device.mounts.find(item => item.name === grant[1]);
      if (!mount) throw new Error("The folder is no longer mounted");
      const folder = await mountedFilePath(mount.folder, grant[2] ?? "");
      const entries = await Promise.all((await readdir(folder, { withFileTypes: true })).map(async entry => {
        if (!isUserFileName(entry.name)) return;
        const path = root + "/" + entry.name;
        if (entry.isDirectory()) return { name: entry.name, path, kind: "directory" as const, size: 0 };
        if (!entry.isFile()) return;
        const file = await exists(join(folder, entry.name));
        if (file?.isFile() && file.nlink === 1) return { name: entry.name, path, kind: "file" as const, size: file.size, mime: mime(entry.name), modified: file.mtimeMs };
      }));
      await mountedFilePath(mount.folder, grant[2] ?? "");
      if (scope !== this.workspace || this.switching || this.closing || !scope.device.mounts.includes(mount)) throw new Error("The folder is no longer mounted.");
      return entries.filter(entry => entry !== undefined);
    }
    const entries: FileItem[] = [];
    const directories = new Set<string>();
    for (const file of await files.list(root)) {
      const relative = root ? file.path.slice(root.length + 1) : file.path;
      if (!relative) continue;
      const [name, ...rest] = relative.split("/");
      const path = root ? root + "/" + name : name!;
      if (rest.length) {
        if (!directories.has(path)) { directories.add(path); entries.push({ name: name!, path, kind: "directory", size: 0 }); }
      } else entries.push(fileItem(file));
    }
    if (active && !root && scope.device.mounts.length) entries.push({ name: "Mounted folders", path: "mounts", kind: "directory", size: 0 });
    if (active && !root && !entries.some(entry => entry.path === "repositories")) entries.push({ name: "Repositories", path: "repositories", kind: "directory", size: 0 });
    return entries;
  }

  private async chooseFolder(text: string) {
    if (this.smoke) return readJson<string | undefined>(join(this.root, "chosen-folder.json"), undefined);
    const result = await dialog.showOpenDialog(this.window()!, { title: text, properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return;
    return realpath(result.filePaths[0]);
  }

  private confirm(title: string, message: string, action = "Delete", cancel?: string) {
    if (!this.window()) return Promise.resolve(false);
    for (const resolve of this.confirmations.values()) resolve(false);
    this.confirmations.clear();
    const id = ++this.nextConfirmation;
    return new Promise<boolean>(resolve => {
      this.confirmations.set(id, resolve);
      this.emit({ type: "confirm", id, title, message, action, cancel });
    });
  }

  private async send(input: Calls["send"][0], scheduled?: Parameters<Conversations["send"]>[2], track?: Parameters<Conversations["send"]>[3]) {
    const scope = this.workspace;
    const selectionVersion = this.selectionVersion;
    if (this.switching) throw new Error("Wait for the Profile to finish opening");
    const current = input.id ? await scope.conversations.get(input.id) : undefined;
    const fresh = !input.id && !input.temporary && !scheduled && !track && input.agent === undefined;
    const agent = (fresh && scope.conversations.agents.defaultEndpoint ? { endpoint: scope.conversations.agents.defaultEndpoint } : input.agent) ?? undefined;
    const remote = !!(current?.agent || agent);
    const model = remote ? undefined : input.model ?? current?.model ?? scope.device.selectedModel;
    if (!model && !remote) throw new ProfileRPCError(-32000, "Choose a model to start a conversation");
    if (!input.text?.trim() && !input.attachments.length && !input.skill) throw new Error("Enter a message");
    if (input.text.length > 200000 || input.attachments.length > 12) throw new Error("The message exceeds the desktop limit");
    if (model) {
      const available = await scope.providers.list();
      if (!available.find(item => item.id === model.provider)?.configured) throw new ProfileRPCError(-32000, "Connect the selected provider before sending a message");
    }
    const conversation = await scope.conversations.send({ ...input, agent, model },
      (session, id, temporary, files) => this.stageAttachments(session, id, temporary, files), scheduled, track);
    if (scope !== this.workspace || this.switching) return conversation;
    for (const file of input.attachments) this.forgetAttachment(file.id);
    if (!scheduled && !track && this.selectionVersion === selectionVersion) this.selected = conversation.id;
    this.emitConversation(conversation);
    return conversation;
  }

  private async openWebsite({ url, ...input }: Calls["websiteOpen"][0]) {
    const scope = this.workspace;
    const { selectionVersion } = this;
    if (this.switching) throw new Error("Wait for the Profile to finish opening");
    const choice = input.model ?? scope.device.selectedModel;
    const connected = (await scope.providers.list()).some(provider => provider.id === choice?.provider && provider.configured);
    const conversation = await scope.conversations.openPage({ ...input, url: webURL(url), model: connected ? choice : undefined });
    if (scope !== this.workspace || this.switching) return conversation;
    if (this.selectionVersion === selectionVersion) this.selected = conversation.id;
    this.emitConversation(conversation);
    return conversation;
  }

  private scheduleOp<T>(operation: (scope: Workspace) => Promise<T>, scope = this.workspace) {
    const task = this.scheduling.then(() => {
      if (scope !== this.workspace || this.closing) throw new Error("The schedule’s Profile is no longer open.");
      return operation(scope);
    });
    this.scheduling = task.catch(() => {});
    return task;
  }

  private async runSchedule(scope: Workspace, id: string, manual: boolean) {
    if (this.switching) throw new Error("Wait for the Profile to finish opening.");
    const { record, token, model } = await scope.schedules.claim(id, manual);
    let run: Parameters<NonNullable<Parameters<Conversations["send"]>[2]>["started"]>[0] | undefined;
    let key: string | undefined;
    const failed = (error: unknown) => ({ failed: { _0: errorText(error).slice(0, 500) } });
    const finish = (outcome: Parameters<Schedules["settle"]>[2]) => this.scheduleOp(
      () => scope.schedules.settle(record.id, token, outcome), scope);
    const report = (error: unknown) => { if (!this.closing) this.error(error); };
    try {
      const catalog = scope.services.list();
      const services = record.services.map(name => catalog.find(service => service.id === name.replace(/^ios:/, "device:") || service.id.split(":").at(-1) === name)?.id);
      if (services.some(service => !service)) throw new Error("One of this schedule’s services is unavailable.");
      const prior = record.conversationID ? await scope.conversations.get(scope.schedules.conversationKey(record.conversationID)) : undefined;
      const text = expandedIntent(record);
      const conversation = await this.send({ id: prior?.id, text, model, temporary: false, attachments: [],
        services: [...new Set([...(prior?.services ?? []), ...services as string[]])] }, {
        id: record.id, name: record.name,
        bind: async conversation => {
          await scope.schedules.bind(record.id, token, conversation);
          key = conversation;
          scope.requests.unattended.add(conversation);
          this.scheduleAttention.set(conversation, () => {
            this.scheduleAttention.delete(conversation);
            void finish(failed("The schedule needs attention in Ox.")).catch(report);
          });
        },
        started: pending => { run = pending; },
      });
      void run!.then(({ receipt, messages }) => {
        if (receipt.status === "done") return finish({ succeeded: {} });
        if (receipt.reason === "aborted") return finish({ cancelled: {} });
        const last = messages.at(-1);
        return finish(failed(last?.role === "assistant" && last.errorMessage || "The model did not finish the scheduled response."));
      }, error => finish(failed(error))).catch(report).finally(() => { this.scheduleAttention.delete(conversation.id); scope.requests.unattended.delete(conversation.id); });
      return conversation;
    } catch (error) {
      if (key) { this.scheduleAttention.delete(key); scope.requests.unattended.delete(key); }
      await scope.schedules.settle(record.id, token, failed(error));
      throw error;
    }
  }

  private async stopScheduled(scope: Workspace, conversation?: string) {
    if (!conversation) return;
    this.requests.cancel(conversation);
    await scope.conversations.stop(conversation).catch(error => this.error(error));
  }

  private async runScheduleTool(scope: Workspace, name: ScheduleToolName, input: ScheduleToolInput, conversation: string) {
    switch (name) {
    case "list": return scope.schedules.agentList();
    case "create": {
      const catalog = scope.services.list();
      for (const service of input.services ?? []) {
        if (!catalog.some(item => item.id === service.replace(/^ios:/, "device:") || item.id.split(":").at(-1) === service)) throw new Error("An attached schedule service is unavailable.");
      }
      return scope.schedules.agentCreate(input, conversation);
    }
    case "complete": return scope.schedules.complete(conversation);
    case "delete": await this.stopScheduled(scope, await scope.schedules.remove(input.id!)); return { id: input.id, deleted: true };
    case "enable": {
      const { result, stop } = await scope.schedules.enable(input.id!, input.enabled!);
      await this.stopScheduled(scope, stop);
      return result;
    }
    case "run": await this.runSchedule(scope, input.id!, true); return { id: input.id, started: true };
    }
  }

  private tick() {
    return this.scheduleOp(async scope => {
      if (this.switching) return;
      for (const id of await scope.schedules.expire()) await this.stopScheduled(scope, id);
      const [record] = await scope.schedules.due();
      if (record && !this.switching && !this.closing) await this.runSchedule(scope, record.id, false);
    });
  }

  private async oauth(id: string) {
    if (this.loginAbort) throw new Error("Finish or cancel the current sign-in first.");
    const scope = this.workspace;
    const controller = new AbortController();
    this.loginAbort = { provider: id, controller };
    this.emit({ type: "login", value: { provider: id } });
    const open = (address: string) => {
      const url = webURL(address);
      if (this.smoke && id === "chatgpt") return jsonWrite(join(this.root, "chatgpt-sign-in.json"), {
        authorize: url.origin + url.pathname, host: url.searchParams.get("ext_agent_host_id"),
        resource: url.searchParams.get("resource"), scope: url.searchParams.get("scope"), agent: url.searchParams.get("agent_name_hint"),
        state: url.searchParams.get("state"), nonce: url.searchParams.get("nonce"), client: url.searchParams.get("client_id"), prompt: url.searchParams.get("prompt"),
      });
      return this.openSignIn(url.href);
    };
    try {
      return await scope.providers.login(id, {
        signal: controller.signal,
        prompt: input => {
          if (id === "github-copilot" && input.type === "text") return Promise.resolve("");
          const callback = id === "chatgpt" && input.type === "manual_code";
          return scope.requests.ask({ conversation: "@login", kind: callback ? "callback" : input.type === "secret" || input.type === "manual_code" ? "secret" : "choice",
            title: callback ? "Finish signing in with ChatGPT" : input.message,
            detail: callback ? "Continue in your browser. OpenOx will connect when you finish." : "",
            custom: input.type !== "select", optional: input.type === "text", choices: input.type === "select" ? input.options.map(item => item.id) : [] }, input.signal);
        },
        notify: event => {
          if (event.type === "auth_url") void open(event.url).catch(error => controller.abort(error));
          else if (event.type === "device_code") {
            if (this.loginAbort?.controller !== controller) return;
            this.loginAbort.page = { code: event.userCode, url: webURL(event.verificationUri).href };
            this.emit({ type: "login", value: { provider: id, code: event.userCode } });
          } else if ("message" in event) this.emit({ type: "notice", text: event.message });
        },
      });
    } finally {
      if (this.loginAbort?.controller === controller) this.loginAbort = undefined;
      this.emit({ type: "login" });
    }
  }

  private async openSignIn(url: string) {
    if (this.smoke) Log.app.info(`App.signIn page=${new URL(url).origin}`);
    else await shell.openExternal(url);
  }

  private serviceHost(): ServiceHost {
    const host = this;
    return {
      get workspace() { return host.workspace; },
      get switching() { return host.switching; },
      get closing() { return host.closing; },
      get root() { return host.root; },
      get smoke() { return host.smoke; },
      get resourceURLs() { return host.resourceURLs; },
      get serviceProposal() { return host.serviceProposal; },
      set serviceProposal(value) { host.serviceProposal = value; },
      window: () => host.window(),
      confirm: (title, message, action) => host.confirm(title, message, action),
      chooseFolder: text => host.chooseFolder(text),
      emitConversation: value => host.emitConversation(value),
    };
  }

  async call<K extends Call>(name: K, input: Calls[K][0]): Promise<Calls[K][1]> {
    if (!Object.hasOwn(this.handlers, name)) throw new Error("Unknown desktop operation");
    if (this.startup.kind === "failed" && !startupCalls.has(name)) {
      if (name === "snapshot") return this.retryStartup() as Promise<Calls[K][1]>;
      throw new Error(this.startup.failure.message);
    }
    return this.handlers[name](input) as Promise<Calls[K][1]>;
  }

  private readonly serviceOperations = serviceHandlers(this.serviceHost());
  private readonly skillOperations = skillHandlers(Object.assign(this.serviceHost(), { inactiveFiles: (profile?: string) => this.inactiveFiles(profile) }));

  private async previewConversation(path: string) {
    const scope = this.workspace;
    const stat = await exists(path);
    if (!stat?.isFile() || stat.size > 100 * 1024 * 1024) throw new Error("The conversation package is too large");
    const source = await importApplePackage(path);
    if (scope !== this.workspace || this.switching) throw new Error("The Profile changed. Open the conversation again.");
    const token = randomUUID();
    this.conversationProposal = { token, scope, source };
    return { token, title: source.title, messages: source.messages, files: source.attachments.length, compacted: source.compacted, services: source.services,
      bytes: source.attachments.reduce((total, file) => total + file.bytes.length, 0) };
  }

  private async previewImport(path: string): Promise<ImportProposal | undefined> {
    switch (extname(path).toLowerCase()) {
      case ".skill": return { type: "skillImport", proposal: await this.skillOperations.propose(path) };
      case ".conversation": case ".chat": return { type: "conversationImport", proposal: await this.previewConversation(path) };
      case ".service": return { type: "serviceImport", proposal: await proposeService(this.serviceHost(), path, false) };
    }
  }

  private handlers: { [K in Call]: (input: Calls[K][0]) => Promise<Calls[K][1]> } = {
    snapshot: () => this.snapshot(),
    preferences: async input => {
      const p = { ...this.journal.preferences };
      if (input.appearance && ["system", "light", "dark"].includes(input.appearance)) p.appearance = input.appearance;
      for (const key of ["onboarding", "notifications", "followUps"] as const) if (typeof input[key] === "boolean") p[key] = input[key];
      for (const key of ["locale", "speechLocale"] as const) if (typeof input[key] === "string") p[key] = input[key]!.slice(0, 48);
      this.journal.preferences = p;
      await jsonWrite(this.profileFile, this.journal);
      this.applyLocale();
      return this.snapshot();
    },
    providers: () => this.workspace.providers.list(),
    providerKey: ({ provider, key }) => this.workspace.providers.key(provider, key),
    providerCustom: input => this.workspace.providers.add(input),
    providerDiscover: ({ id, url, key }) => this.workspace.providers.discoverCustom(url, key, id),
    providerRemove: async ({ provider }) => {
      const scope = this.workspace;
      const name = (await scope.providers.list()).find(item => item.id === provider)?.name ?? "this provider";
      if (!await this.confirm(`Remove ${name}?`, "Its address, models and API key are removed from this Profile.", "Remove") || scope !== this.workspace) return;
      await scope.providers.remove(provider);
      if (scope.device.selectedModel?.provider === provider) {
        scope.device.selectedModel = undefined;
        await this.saveDevice();
      }
      this.emit({ type: "state", value: await this.snapshot() });
      return scope.providers.list();
    },
    providerLoginOpen: async () => {
      const page = this.loginAbort?.page;
      if (!page) return;
      clipboard.writeText(page.code);
      await this.openSignIn(page.url);
    },
    providerLoginCancel: async () => { this.loginAbort?.controller.abort(new Error("Sign-in cancelled.")); },
    providerLogin: ({ provider }) => this.oauth(provider),
    providerRefresh: ({ provider }) => this.workspace.providers.reload(provider),
    providerLogout: async ({ provider }) => {
      const scope = this.workspace;
      const choice = (await scope.providers.list()).find(item => item.id === provider);
      const account = choice?.access !== "key";
      if (!choice || !await this.confirm(account ? `Sign out of ${choice.name}?` : `Remove the ${choice.name} key?`,
        account ? `You'll need to log in again to use ${choice.name}.` : `You'll need to add a key again to use ${choice.name}.`, account ? "Sign Out" : "Remove") || scope !== this.workspace) return;
      if (this.loginAbort?.provider === provider) this.loginAbort.controller.abort(new Error("Sign-in cancelled by disconnect."));
      return scope.providers.logout(provider);
    },
    modelDefault: async ({ model }) => {
      this.workspace.device.selectedModel = modelChoice(this.workspace.providers.require(model));
      await this.saveDevice();
      return this.snapshot();
    },
    search: ({ query }) => this.workspace.conversations.search(query),
    stepDetail: ({ conversation, step }) => this.workspace.conversations.stepDetail(conversation, step),
    conversation: async ({ id }) => {
      const revision = ++this.selectionVersion;
      const scope = this.workspace;
      const value = await scope.conversations.get(id);
      await scope.conversations.markRead(id);
      if (this.workspace === scope && this.selectionVersion === revision) this.selected = id;
      return { ...value, unread: false };
    },
    conversationClear: async () => { this.selectionVersion++; this.selected = undefined; },
    conversationChildren: ({ id }) => this.workspace.conversations.children.rows(id),
    send: input => this.send(input),
    visitedSites: () => this.workspace.services.visitedSites(),
    websiteOpen: input => this.openWebsite(input),
    stop: async ({ id }) => { await this.workspace.conversations.stopCurrentTurn(id); },
    rerun: ({ id, entry, text }) => this.rerun(id, entry, text),
    cancelQueued: ({ id, queued }) => this.workspace.conversations.cancelQueued(id, queued),
    backgroundCancel: ({ id, job }) => this.workspace.conversations.cancelBackground(id, job),
    withdrawQueued: ({ id }) => this.workspace.conversations.withdrawQueued(id),
    retry: ({ id }) => this.workspace.conversations.retry(id),
    rename: ({ id, title: name }) => this.workspace.conversations.change(id, { title: title(name) || "New conversation" }),
    favorite: ({ id, value }) => this.workspace.conversations.change(id, { favorite: value }),
    confirmAnswer: async ({ id, value }) => {
      this.confirmations.get(id)?.(value);
      this.confirmations.delete(id);
    },
    remove: async ({ id, confirmed }) => {
      const scope = this.workspace;
      if (!confirmed && !await this.confirm("Delete conversation?", "This permanently erases the conversation, its messages and its files from this PC. This can't be undone.")) return;
      if (this.workspace !== scope || this.switching) throw new Error("The Profile changed while the confirmation was open.");
      await scope.conversations.remove(id);
    },
    fork: ({ id, entry }) => this.workspace.conversations.fork(id, entry),
    conversationOptions: ({ id, ...options }) => this.workspace.conversations.change(id, options),
    agents: async () => {
      const { conversations } = this.workspace;
      void conversations.agents.refreshUnknown();
      return conversations.agentList();
    },
    agentAdd: async ({ name, address }) => {
      const { conversations } = this.workspace;
      const endpoint = RemoteAgentDirectory.endpoint(address);
      if (!endpoint) throw new Error("Enter a Tailscale name such as my-mac.tailnet.ts.net, or a ws:// or wss:// address.");
      conversations.agents.add(name, endpoint);
      return conversations.agentList();
    },
    agentRemove: async ({ endpoint }) => {
      const { conversations } = this.workspace;
      if (!await this.confirm("Remove this agent?", "Conversations that use it stay in Ox but can't continue until it's added again.", "Remove")) return conversations.agentList();
      conversations.agents.remove(endpoint);
      return conversations.agentList();
    },
    agentDefault: async ({ endpoint }) => {
      const { conversations } = this.workspace;
      if (endpoint !== null && !conversations.agents.agent(endpoint)) throw new Error("Choose one of your agents.");
      conversations.agents.setDefault(endpoint ?? undefined);
      return conversations.agentList();
    },
    agentDefaultModel: async ({ endpoint, model }) => {
      const { conversations } = this.workspace;
      if (!conversations.agents.agent(endpoint)) throw new Error("Choose one of your agents.");
      conversations.agents.setDefaultModel(model ?? undefined, endpoint);
      return conversations.agentList();
    },
    agentRefresh: async ({ endpoint }) => {
      const { conversations } = this.workspace;
      if (endpoint) await conversations.agents.refresh(endpoint);
      else await conversations.agents.refreshAll();
      return conversations.agentList();
    },
    conversationAgent: ({ id, endpoint, model, thinking }) => this.workspace.conversations.setAgent(id, { endpoint, model, thinking }),
    conversationRepositoryStatus: async ({ id, root }) => decodeRemoteGitStatus(await this.workspace.conversations.remote.repositoryRequest(id, "status", root)),
    conversationRepositoryDiff: async ({ id, root, path }) => {
      const diff = await this.workspace.conversations.remote.repositoryRequest(id, "diff", root, { path }) as { diff?: unknown; binary?: unknown; truncated?: unknown } | null;
      if (typeof diff?.diff !== "string") throw new Error("The agent returned an invalid diff");
      return { diff: diff.diff, binary: diff.binary === true, truncated: diff.truncated === true };
    },
    conversationRepositorySwitch: async ({ id, root, branch }) => {
      const { conversations } = this.workspace;
      const status = decodeRemoteGitStatus(await conversations.remote.repositoryRequest(id, "switch", root, { branch }));
      this.emitConversation(await conversations.get(id));
      return status;
    },
    conversationExport: async ({ id }) => {
      const scope = this.workspace;
      const conversation = await scope.conversations.get(id);
      if (conversation.temporary || conversation.running) throw new Error("Export is available for saved, idle conversations");
      const result = this.smoke ? { canceled: false, filePath: join(this.root, "conversation-preview.conversation") } : await dialog.showSaveDialog(this.window()!, { title: "Export conversation", defaultPath: downloadName(Array.from(conversation.title.replace(/[\\/]/g, "-")).slice(0, 80).join("") || "Conversation").replace(/\.+$/, "") + ".conversation", filters: [{ name: "Ox conversation", extensions: ["conversation"] }, { name: "Markdown", extensions: ["md"] }] });
      if (!result.filePath || result.canceled) return false;
      if (this.workspace !== scope || this.switching) throw new Error("The Profile changed while the export dialog was open.");
      if (extname(result.filePath).toLowerCase() === ".md") {
        await atomicWrite(result.filePath, "# " + conversation.title + "\n\n" + conversation.messages.filter(item => item.role !== "tool")
          .map(item => "## " + (item.role === "user" ? "You" : "Ox") + "\n\n" + item.text).join("\n\n"));
        return true;
      }
      const entries = await scope.conversations.exportEntries(id);
      const attachments = [];
      for (const attachment of conversation.messages.flatMap(message => message.attachments ?? [])) {
        const data = await this.profileFileRead(attachment.id, scope);
        attachments.push({ ...attachment, base64: data.toString("base64") });
      }
      if (this.workspace !== scope || this.switching) throw new Error("The Profile changed before the conversation could be exported.");
      await exportAppleConversation(result.filePath, conversation, entries, attachments);
      return true;
    },
    conversationImport: async () => {
      const path = this.smoke ? join(this.root, "conversation-preview.conversation") : (await dialog.showOpenDialog(this.window()!, { title: "Import Conversation", properties: ["openFile"],
        filters: [{ name: "Ox conversations", extensions: ["conversation", "chat"] }] })).filePaths[0];
      return path ? this.previewConversation(path) : null;
    },
    conversationImportConfirm: async ({ token }) => {
      const proposal = this.conversationProposal;
      const scope = this.workspace;
      if (proposal?.token !== token || proposal.scope !== scope || this.switching) throw new Error("Open the conversation again before adding it.");
      const { source } = proposal;
      const conversations = scope.conversations;
      const created = await conversations.create(false, source.title, []);
      try {
        const { session, id, reference } = await conversations.session(created.id);
        const files = new Map<string, ImportedFile>();
        for (const file of source.attachments) {
          const name = file.name.replace(/[^\p{L}\p{N}. _-]/gu, "_").replace(/[. ]+$/, "") || "Attachment";
          const target = await this.unusedName(session, "conversations/" + id + "/", name);
          const receipt = await session.runtime.writeFile(file.bytes, target);
          const fileReference = receipt.reference as ImportedFile["reference"] | undefined;
          if (typeof fileReference?.oxAttachment !== "string") throw new Error("The imported attachment has no file reference");
          files.set(file.name.toLowerCase(), { id: target, name, mime: mime(name), size: file.bytes.length, reference: fileReference });
        }
        if (this.workspace !== scope || this.switching) throw new Error("The Profile changed while importing the conversation.");
        await session.runtime.command({ action: "conversationPopulate", reference, entries: source.entries(files, "ox-native:" + newID()) });
        Log.app.info(`ProfileRepository.import conversation=${reference.conversationID} files=${files.size}`);
        this.conversationProposal = undefined;
        return await conversations.get(created.id);
      } catch (error) {
        Log.app.error(`ProfileRepository.import failed error=${errorText(error)}`);
        await conversations.remove(created.id).catch(cleanup => Log.app.error(`ProfileRepository.import cleanup failed error=${errorText(cleanup)}`));
        throw error;
      }
    },
    profileParent: async () => {
      const folder = await this.chooseFolder("Choose Where to Save the Profile");
      if (!folder) return null;
      if (this.journal.profiles.some(item => inside(item.folder, folder)) || inside(this.root, folder)) throw new Error("Choose a location outside your Profile folders.");
      this.profileParents.add(folder);
      return folder;
    },
    profileDetail: async ({ id }) => {
      const profile = this.registeredProfile(id);
      if (id === this.workspace.profile.id) return { state: "current", allowsConnections: this.workspace.connectionAccess.allowsConnections };
      const { version } = await this.profileConfiguration(profile);
      return { state: ProfileMigrator.state(version) === "current" ? "current" : "needsOpening", allowsConnections: await this.connectionSettings(id).load(), agent: this.defaultAgentName(profile) };
    },
    profileMove: ({ id }) => this.exclusiveProfile(() => this.moveProfile(this.registeredProfile(id))),
    profileRemove: ({ id }) => this.exclusiveProfile(() => this.removeProfile(this.registeredProfile(id))),
    profileCreate: ({ name, parent }) => this.exclusiveProfile(async () => {
      if (parent && !this.profileParents.has(parent)) throw new Error("Choose the folder again.");
      const created = await this.newProfile(name, parent);
      try { return await this.switchProfile(created, true); }
      catch (error) {
        if (this.workspace?.profile.id !== created.id && this.journal.active !== created.id) await rm(created.folder, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    }),
    profileOpen: async () => {
      const folder = await this.chooseFolder("Open Existing Profile");
      if (!folder) return null;
      const config = await readJson<{ id: string; version: string } | undefined>(await confined(folder, ".ox/profile.json"), undefined);
      if (!config || !validID(config.id)) throw new Error("Choose a portable Ox Profile or Windows Profile backup");
      const previous = this.journal.profiles.find(item => item.id.toUpperCase() === config.id.toUpperCase());
      if (previous && previous.folder !== folder) throw new Error("This Profile is already registered. Choose its original folder to avoid opening two copies of the same Profile.");
      return this.switchProfile({ id: config.id, name: basename(folder), folder }, !previous);
    },
    profileLocate: async input => {
      if (input) {
        const missing = this.registeredProfile(input.id);
        const folder = await this.chooseFolder("Locate Profile Folder");
        if (!folder) return null;
        const config = await readJson<{ id: string } | undefined>(await confined(folder, ".ox/profile.json"), undefined);
        if (config?.id.toUpperCase() !== missing.id.toUpperCase()) throw new Error("Choose the original folder for this Profile. The selected folder belongs to a different Profile.");
        return this.switchProfile({ ...missing, folder }, true);
      }
      if (this.startup.kind !== "failed" || this.startup.failure.recovery !== "locateFolder" || !this.startup.failure.profile) throw new Error("No Profile folder needs to be located.");
      const expected = this.startup.failure.profile;
      const folder = await this.chooseFolder("Locate Profile Folder");
      if (!folder) return null;
      const config = await readJson<{ id: string } | undefined>(await confined(folder, ".ox/profile.json"), undefined);
      if (config?.id.toUpperCase() !== expected.id.toUpperCase()) throw new Error(`This folder isn’t the Profile “${expected.name}”. Choose the folder that contains it.`);
      Log.app.info(`RootView.startup locateProfile id=${expected.id}`);
      return this.switchProfile({ id: expected.id, name: expected.name, folder }, true);
    },
    startupStatus: async () => this.startup.kind === "failed" ? this.startup.failure : null,
    profileSwitch: async ({ id }) => {
      if (this.profileOperation === "running") throw new Error("A Profile operation is already in progress");
      return this.switchProfile(this.registeredProfile(id));
    },
    profileRename: async ({ id = this.workspace.profile.id, name }) => {
      await this.renameProfile(id, name);
      return this.snapshot();
    },
    profileAllowConnections: async ({ id, allowed }) => {
      if (typeof allowed !== "boolean" || this.switching || this.closing) throw new Error("The active Profile is unavailable.");
      const scope = this.workspace;
      if (id && id !== scope.profile.id) {
        await this.connectionSettings(this.registeredProfile(id).id).save(allowed);
        return this.snapshot();
      }
      await scope.connectionAccess.set(allowed, () => scope === this.workspace && !this.closing);
      return this.snapshot();
    },
    profileBackup: input => this.exclusiveProfile(async () => {
      const profile = this.registeredProfile(input?.id);
      const folder = await this.chooseFolder("Choose Profile Backup Location");
      if (!folder) return false;
      const stem = folderName(profile.name) + " Backup";
      let target = join(folder, stem);
      for (let suffix = 2; await exists(target); suffix++) target = join(folder, stem + " " + suffix);
      await this.copyProfile(profile, target);
      return true;
    }),
    profileReveal: async input => { const result = await shell.openPath(this.registeredProfile(input?.id).folder); if (result) throw new Error(result); },
    memory: async ({ name, value, profile: id }) => {
      if (!["MEMORY.md", "SOUL.md"].includes(name)) throw new Error("Unknown Profile document");
      const { files: profile } = await this.profileContents(id);
      if (value !== undefined) { await profile.write(name, value); return value; }
      return profile.text(name);
    },
    files: ({ path, profile }) => this.profileFiles(path, profile),
    conversationUsage: ({ id }) => this.workspace.conversations.usage(id),
    imageLoad: ({ url }) => this.workspace.tools.image(url),
    fileRead: async ({ path, profile, excerpt }) => {
      const { active, files } = await this.profileContents(profile);
      if (!active) return this.fileContents(Buffer.from(await files.bytes(profilePath(path))), path, this.workspace, undefined, excerpt);
      if (isAgentDownload(path)) return this.downloadPreview(await this.profileDownload(path));
      const scope = this.workspace;
      return this.fileContents(await this.profileFileRead(path, scope), path, scope, undefined, excerpt);
    },
    fileExists: async ({ path, profile }) => {
      const target = profilePath(path);
      const { files } = await this.profileContents(profile);
      if (/^(?:repositories|skills)\//.test(target)) return true;
      if (!target.startsWith("mounts/")) return !!await files.record(target);
      const location = await this.fileLocation(target, profile).catch(() => undefined);
      return !!location && !!await exists(location);
    },
    fileWrite: async ({ path, text, profile }) => {
      const target = profilePath(path);
      const { active, files } = await this.profileContents(profile);
      if (!active) { await files.write(target, text); return; }
      if (target === "mounts" || target.startsWith("mounts/")) throw new Error("Mounted files are opened in read-only mode");
      if (target.startsWith("repositories/")) await this.workspace.services.repositoryWriteFile(target, text);
      else await files.write(target, text);
    },
    fileRemove: async ({ path, profile }) => {
      const scope = this.workspace;
      const target = profilePath(path);
      const { active, files } = await this.profileContents(profile);
      if (target === "mounts" || target.startsWith("mounts/")) throw new Error("Mounted files are read-only");
      if (!await this.confirm("Delete this file?", `“${basename(path)}” moves to the Recycle Bin. Existing conversation references will show it as deleted.`, "Delete") || scope !== this.workspace || this.switching) return false;
      if (active && target.startsWith("repositories/")) await scope.services.repositoryRemoveFile(target);
      else await files.remove(target);
      if (active) await scope.conversations.filesChanged();
      return true;
    },
    fileSave: async ({ path, profile }) => {
      const { active, files } = await this.profileContents(profile);
      if (active && isAgentDownload(path)) return this.saveDownload(await this.profileDownload(path));
      const bytes = active ? await this.profileFileRead(path) : Buffer.from(await files.bytes(profilePath(path)));
      const file = await dialog.showSaveDialog(this.window()!, { defaultPath: basename(path), title: "Save a copy" });
      if (!file.filePath || file.canceled) return false;
      await atomicWrite(file.filePath, bytes);
      return true;
    },
    fileRename: async ({ path, name, profile }) => {
      const { active, files } = await this.profileContents(profile);
      const target = profilePath(path);
      if (/^(?:mounts|repositories)(?:\/|$)/.test(target)) throw new Error("Files in this folder can’t be renamed from Ox");
      const { from, to } = await files.rename(target, name);
      if (active) await this.workspace.conversations.renameFileReferences(from.id, to.id);
      Log.app.info(`ProfileRepository.file move profile=${profile ?? this.workspace.profile.id} from=${from.path} to=${to.path}`);
      return to.path;
    },
    fileThumbnail: async ({ path, profile }) => {
      const draft = this.drafts.get(path);
      if (!/^(?:image|video)\/|^application\/pdf$/.test(draft?.attachment.mime ?? mime(path))) return null;
      const location = draft ? draft.path : await this.fileLocation(path, profile).catch(() => undefined);
      if (!location) return null;
      const image = await nativeImage.createThumbnailFromPath(location, { width: 256, height: 256 }).catch(() => undefined);
      return image && !image.isEmpty() ? image.toDataURL() : null;
    },
    fileOpen: async ({ path, profile }) => {
      if (!opensInApp(path)) throw new Error("Ox doesn’t open this type of file. Save a copy instead.");
      const location = await this.localFile(path, profile);
      Log.app.info(`ProfileFiles.open name=${basename(location)}`);
      const failure = this.smoke ? "" : await shell.openPath(location);
      if (failure) throw new Error(failure);
    },
    fileReveal: async ({ path, profile }) => {
      const location = await this.localFile(path, profile);
      Log.app.info(`ProfileFiles.reveal name=${basename(location)}`);
      if (!this.smoke) shell.showItemInFolder(location);
    },
    fileWatch: target => this.watchFile(target),
    conversationFiles: ({ id }) => this.conversationFiles(id),
    mountAdd: async () => await this.mountFolder() ? this.snapshot() : null,
    mountRemove: async ({ name }) => {
      const scope = this.workspace;
      if (!await this.confirm("Disconnect folder?", `Ox will stop using “${name}”. The folder and its files stay where they are.`, "Disconnect") || scope !== this.workspace || this.switching) return this.snapshot();
      await this.unmountFolder(name);
      return this.snapshot();
    },
    attachmentImport: async ({ path, profileID }) => {
      if (this.switching || profileID && profileID !== this.workspace.profile.id) throw new Error("The Profile changed while opening attachments.");
      return this.attachFile(path);
    },
    attachmentPaste: async ({ name, mime: kind, bytes, profileID }) => {
      if (this.switching || profileID && profileID !== this.workspace.profile.id) throw new Error("The Profile changed while opening attachments.");
      return this.captureImage(name, Buffer.from(bytes), kind);
    },
    attachmentDiscard: async ({ id }) => { this.forgetAttachment(id); },
    attachmentPreview: async ({ id }) => {
      const scope = this.workspace;
      const draft = this.drafts.get(id);
      if (draft) return this.rememberFile(draft.bytes ?? await readFile(draft.path!), draft.attachment.mime, scope);
      if (id.startsWith("artifacts/") && this.selected?.startsWith("temporary:")) {
        const { session } = await scope.conversations.session(this.selected);
        return this.rememberFile(Buffer.from(await new ProfileFiles(session.runtime).bytes(id)), mime(id), scope);
      }
      const kind = mime(id);
      return this.rememberFile(await this.profileFileRead(id, scope), kind, scope, kind === "text/html" && !isAgentDownload(id));
    },
    ...this.skillOperations.handlers,
    schedules: () => this.workspace.schedules.list(),
    scheduleSave: ({ schedule }) => this.scheduleOp(scope => scope.schedules.update(schedule)),
    scheduleRemove: async ({ id }) => {
      const scope = this.workspace;
      if (!(await this.confirm("Delete schedule?", "Future runs will be cancelled."))) return;
      await this.scheduleOp(async () => this.stopScheduled(scope, await scope.schedules.remove(id)), scope);
    },
    scheduleRun: ({ id }) => this.scheduleOp(scope => this.runSchedule(scope, id, true)),
    respond: async ({ id, answer }) => { this.requests.respond(id, answer); },
    respondForm: async ({ id, fields }) => {
      if (this.switching || this.closing) throw new Error("The conversation’s Profile changed.");
      await this.requests.submitForm(id, fields);
    },
    requests: async ({ id }) => this.requests.history(id),
    openExternal: ({ url }) => shell.openExternal(webURL(url).href),
    notificationState: async () => {
      if (process.platform !== "win32") return "on";
      const values = await Promise.all([["PushNotifications", "ToastEnabled"], ["Notifications\\Settings\\" + applicationModelID, "Enabled"]].map(([key, value]) =>
        promisify(execFile)(registry, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\" + key, "/v", value!], { windowsHide: true }).then(({ stdout }) => /0x0\s*$/m.test(stdout), () => false)));
      return values.some(Boolean) ? "blocked" : "on";
    },
    notificationSettings: () => shell.openExternal("ms-settings:notifications"),
    memoryIntentShown: async () => {
      try { await AppStateStore.shared.update(state => { state.memoryIntentDisplays = Math.min(3, state.memoryIntentDisplays + 1); }); }
      catch (error) { Log.app.error(`ConversationComposer.starterCount save failed error=${errorText(error)}`); return; }
      Log.ui.info(`ConversationComposer.importMemoryIntent shown display=${AppStateStore.shared.value.memoryIntentDisplays}`);
      this.emit({ type: "state", value: await this.snapshot() });
    },
    speechLanguages: async () => {
      if (process.platform !== "win32") return [];
      const script = "Add-Type -AssemblyName System.Speech;[System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()|ForEach-Object{$_.Culture.Name}";
      const { stdout } = await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 18000 });
      return [...new Set(stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
    },
    speechStart: async ({ id, locale }) => {
      if (process.platform !== "win32") throw new Error("On-device speech recognition is unavailable for this language.");
      const chosen = locale === "system" ? this.journal.preferences.locale : locale;
      const file = this.smoke ? await readJson<string | undefined>(join(this.root, "voice-preview.json"), undefined) : undefined;
      if (this.smoke && !file) throw new Error("Couldn't start the microphone. Please try again.");
      await this.speech.start(id, chosen === "system" ? "" : chosen, file);
    },
    speechFinish: ({ id }) => this.speech.finish(id),
    speechCancel: async ({ id }) => this.speech.cancel(id),
    ...this.serviceOperations,
    logs: async () => {
      LogFile.shared.synchronize();
      const path = LogFile.url(this.workspace.profile.folder);
      if (await exists(path)) shell.showItemInFolder(path); else await shell.openPath(dirname(path));
    },
    licenses: async () => { const result = await shell.openPath(join(__dirname, "THIRD-PARTY-NOTICES.txt")); if (result) throw new Error(result); },
  };

  async share(argument: string) {
    if (argument.startsWith("openox-windows:")) {
      const url = new URL(argument);
      if (url.hostname !== "share") return;
      const text = url.searchParams.get("text")?.slice(0, 200000);
      const link = url.searchParams.get("url");
      this.emit({ type: "share", text, url: link ? webURL(link).href : undefined });
    } else if (await exists(resolve(argument))) {
      try {
        const value = await this.previewImport(resolve(argument));
        if (value) { this.emit({ type: "import", value }); return; }
      } catch (error) {
        Log.ui.error(`DocumentImport.open source=${basename(argument)} failed error=${errorText(error)}`);
        this.emit({ type: "notice", text: errorText(error), error: true });
        return;
      }
      this.emit({ type: "share", attachments: [await this.attachFile(resolve(argument))] });
    }
  }

  async close() {
    this.loginAbort?.controller.abort(new Error("OpenOx is closing."));
    this.closing = true;
    this.speech.close();
    this.workspace?.connectionAccess.stop();
    await this.switching?.catch(() => {});
    this.workspace?.connectionAccess.stop();
    await this.workspace?.connectionAccess.flush();
    clearInterval(this.timer);
    await this.scheduling;
    this.workspace?.requests.cancel();
    this.workspace?.services.close();
    await this.closeViewed();
    await this.workspace?.conversations.close();
    LogFile.shared.synchronize();
    await this.logTail.catch(() => {});
  }
}
