import { SkillImportView } from "../Skills/SkillImportView";
import { appLanguages, appLocale, t } from "../../../Windows/Renderer/L10n";
import { ConversationImportView } from "../Conversation/ConversationImportView";
import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, BookOpen, Check, Code, Folder, FolderSearch, MessagesSquare, Plus, Scale, Terminal, UserRound } from "lucide-react";
import { ConversationUsagePanel } from "../Conversation/ConversationUsageSheet";
import type { ConversationImport, ServiceImport, SkillImport, Appearance, ModelChoice, ProviderChoice, ProviderLogin, Request, Service, Snapshot, Thinking } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { useLoad, wait, chevron, Field, Form, Group, Row, row, Select, Switch, Empty, type Failure, type Navigate, type Base, type Panel } from "../../UI/SettingsComponents";
import { Button, Sheet, TextButton, type PanelSize } from "../../UI/Surfaces";
import { RequestCard } from "../Conversation/RequestCard";
import appPackage from "../../../package.json" with { type: "json" };
import { ProfilePage, NameForm, Memory } from "../Profile/ProfileSettingsView";
import { ProfileCreationSheet } from "../Profile/ProfileCreationSheet";
import { NotificationSettings } from "./NotificationSetupView";
import { Models, Provider, CustomProvider } from "../Providers/ModelPickerContent";
import { ActionSettingsView, BuiltInActionSettingsView, ServiceActionSettingsView, actionGroupTitle } from "../Services/ActionSettingsView";
import { ServiceList, RemoteMCPPanel, ServiceImportPanel, ServiceDetail, ServiceNameForm, WebsiteAccountForm, Action } from "../Services/ServiceDetailView";
import { BackgroundExecutionsSheet } from "../Conversation/BackgroundExecutionsChip";
import { ConversationFilesSheet } from "../Conversation/ConversationFilesSheet";
import { Files, FileDetail, FileEdit, folderParts } from "../Files/ProfileFilesPage";
import { Skills, SkillEditor } from "../Skills/SkillsListView";
import { Repositories, RepositoryDetail } from "../Services/RepositoriesView";
import { Secrets, SecretEntryDetail, SecretForm } from "../Credentials/SecretSettingsView";
import { Schedules, ScheduleForm } from "../Schedules/ScheduleEditorView";
import { CameraPanel } from "../Conversation/CameraPicker";
import { external } from "../Conversation/ConversationMarkdown";
import { features } from "../Onboarding/OnboardingView";
import { AgentSettings, AgentDefaultModel, RemoteAgentCreation } from "./AgentSettingsView";
import { GitRepositorySheet } from "../Conversation/GitRepositorySheet";

export const settingsCategories = [
  ["settings", "General"], ["models", "Models"], ["services", "Services"],
  ["actionPermissions", "Action Permissions"], ["repositories", "Repositories"], ["secrets", "Secrets"], ["schedules", "Schedules"],
] as const;
export type SettingsCategory = typeof settingsCategories[number][0];

const themes = () => [["system", t("System")], ["light", t("Light")], ["dark", t("Dark")]] as const;
const categoryLabels = (): Record<SettingsCategory, string> => ({ settings: t("General"), models: t("Models"), services: t("Services"), actionPermissions: t("Action Permissions"),
  repositories: t("Repositories"), secrets: t("Secrets"), schedules: t("Schedules") });
const languageOptions = (installed: string[], selected: string) => [["system", t("App language")], ...[...new Set([...installed, ...selected === "system" ? [] : [selected]])]
  .map(code => [code, new Intl.DisplayNames(appLocale(), { type: "language" }).of(code) ?? code] as const).sort((a, b) => a[1].localeCompare(b[1]))] as const;
const links = { community: "https://discord.gg/Sre9DaKAAg", source: "https://github.com/ziyzhu/openox" };
const outbound = (value: string) => <span className="row-outbound">{value}<ArrowUpRight size={15} aria-hidden="true" /></span>;

export type Motion = { reduce: boolean; setReduce: (value: boolean) => void };

export type PanelProps = Base & Motion & {
  onCamera: (file: File) => void; state: Snapshot; update: (value: Snapshot) => void; updateProviders: (value: ProviderChoice[]) => void;
  localModel?: ModelChoice; thinking?: Thinking; choose: (model: ModelChoice) => void; changeThinking: (level: Thinking) => void; scopedModel: boolean;
  attached: string[]; serviceNames: Record<string, string>; toggle: (id: string) => void; removeService: (id: string, kind: Service["kind"]) => Promise<boolean>;
  open: (id: string) => void; imported: (id: string) => void; chooseAgent: (endpoint: string) => void; replace: Navigate; rename: (value: string) => Promise<unknown>; conversationTitle: string;
  authorization?: Request; login?: ProviderLogin; parent?: string; current?: string; profileProgress?: number; recount?: () => void;
};

function AppearanceSettings({ appearance, save, reduce, setReduce }: Motion & { appearance: Appearance; save: (value: Appearance) => void }) {
  return <section className="appearance-settings" aria-label={t("Appearance")}>
    <div className="appearance-theme" role="radiogroup" aria-label={t("Theme")}>
      {themes().map(([theme, label]) => <button key={theme} type="button" role="radio" aria-checked={appearance === theme}
        data-testid={"settings.appearance." + theme} onClick={() => save(theme)}>{label}</button>)}
    </div>
    <div className="provider-list"><Row text={t("Reduce motion")} right={<Switch label={t("Reduce motion")} checked={reduce} onChange={event => setReduce(event.target.checked)} testID="settings.reduceMotion" />} /></div>
  </section>;
}

function SettingsHome({ state, push, update, onError, reduce, setReduce }: Motion & { state: Snapshot; push: Navigate; update: (value: Snapshot) => void; onError: Failure }) {
  useEffect(() => { void call("snapshot", undefined).then(update, onError); }, [update, onError]);
  const [languages] = useLoad(() => call("speechLanguages", undefined), [], onError);
  const save = (prefs: Partial<Snapshot["preferences"]>) => void call("preferences", prefs).then(update, onError);
  return <>
    <Group title={t("Profiles")} footer={t("Profiles hold conversations, files, and memory. Export a backup to keep a copy outside this device.")}>
      {state.profiles.map(profile => profile.state === "missing" ? <Row key={profile.id} text={profile.name} icon={<FolderSearch size={18} />} right={<span className="row-value">{t("Locate Folder…")}</span>}
        testID={"settings.profileLocate." + profile.id} onClick={() => void call("profileLocate", { id: profile.id }).then(value => { if (value) update(value); }, onError)} />
        : <Row key={profile.id} text={profile.name} detail={profile.agent ?? t("This PC")} icon={profile.location === "external" ? <Folder size={18} /> : <UserRound size={18} />}
          right={<>{profile.id === state.profile.id && <Check size={17} className="tint" aria-label={t("Selected")} />}{chevron}</>}
          testID={profile.id === state.profile.id ? "settings.activeProfile" : "settings.profile." + profile.id} onClick={() => push({ type: "profile", value: profile.id })} />)}
      {row(t("Add Profile"), <Plus size={19} />, () => push({ type: "profiles" }), undefined, "settings.profileAdd")}
    </Group>
    <section className="card settings-card settings-appearance">
      <h3>{t("Appearance")}</h3>
      <AppearanceSettings appearance={state.preferences.appearance} save={appearance => save({ appearance })} reduce={reduce} setReduce={setReduce} />
    </section>
    <Group>
      <Row text={t("Language")} right={<Select aria-label={t("Language")} data-testid="settings.language" options={appLanguages.map(([value, name]) => [value, value === "system" ? t(name) : name] as const)}
        value={appLanguages.some(([value]) => value === state.preferences.locale) ? state.preferences.locale : "system"} onChange={event => save({ locale: event.target.value })} />} />
      <Row text={t("Voice input")} right={<Select aria-label={t("Voice input language")} data-testid="settings.speechLanguage" options={languageOptions(languages ?? [], state.preferences.speechLocale)} value={state.preferences.speechLocale}
        onChange={event => save({ speechLocale: event.target.value })} />} />
      <NotificationSettings enabled={state.preferences.notifications} change={notifications => save({ notifications })} onError={onError} />
      <Row text={t("Follow-up suggestions")} right={<Switch label={t("Follow-up suggestions")} checked={state.preferences.followUps} onChange={event => save({ followUps: event.target.checked })} />} />
    </Group>
    <Group>
      {row(t("A few things to know"), <BookOpen size={18} />, () => push({ type: "about" }))}
      <Row text={t("Support / Community")} icon={<MessagesSquare size={18} />} right={outbound(t("Join"))} testID="settings.community" onClick={() => void call("openExternal", { url: links.community }).catch(onError)} />
      <Row text="GitHub" icon={<Code size={18} />} right={outbound(t("Source"))} testID="settings.source" onClick={() => void call("openExternal", { url: links.source }).catch(onError)} />
      <Row text={t("Licenses")} icon={<Scale size={18} />} right={outbound(t("View"))} testID="settings.licenses" onClick={() => void call("licenses", undefined).catch(onError)} />
      <Row text={t("Logs")} icon={<Terminal size={18} />} right={outbound(t("Show"))} testID="settings.logs" onClick={() => void call("logs", undefined).catch(onError)} />
    </Group>
  </>;
}

const titles = (): Record<string, string> => ({ settings: t("General"), profile: t("Profile"), profiles: t("Add Profile"), profileCreate: t("New Profile"), profileRename: t("Rename Profile"),
  models: t("Models"), provider: t("Provider"), customProvider: t("Custom Provider"), services: t("Services"), service: t("Service"), serviceRename: t("Rename Service"), serviceImport: t("Import Service"), remoteMCP: t("Connect Remote MCP"), action: t("Action"), actionPermissions: t("Action Permissions"),
  usage: t("Usage"), files: t("Files"), conversationFiles: t("Files"), executions: t("Executions"), file: t("File"), fileEdit: t("Edit File"), skills: t("Skills"), skill: t("Skill"), skillImport: t("Add Skill"), conversationImport: t("Add Conversation"), memory: t("Memory"), schedules: t("Schedules"), schedule: t("Schedule"),
  repositories: t("Repositories"), repositoryDetail: t("Repository"), agents: t("Default Agent"), agentAdd: t("Add Remote Agent"), agentModel: t("Default model"), agentRepository: t("Repository"), gitRepository: t("Connect Git Repository"), secrets: t("Secrets"), secret: t("Add Secret"), secretDetail: t("Secret"), websiteAccount: t("Add Website Account"), browser: t("Browser"), rename: t("Rename Conversation"), authorization: t("Sign In"), camera: t("Camera"), about: t("A few things to know"), map: t("Conversation Map") });

export const panelTitle = (panel: Panel, state: Snapshot, serviceNames: Record<string, string> = {}) => {
  const name = panel.value ?? "";
  const names = titles();
  switch (panel.type) {
    case "profile": return state.profiles.find(item => item.id === name)?.name ?? state.profile.name;
    case "provider": return state.providers.find(item => item.id === name)?.name ?? names.provider!;
    case "files": return /^conversations\/[^/]+$/.test(name) ? names.files! : name ? folderParts(name, state).at(-1)! : names.files!;
    case "file": return panel.attachment?.name ?? name.split(/[\\/]/).at(-1) ?? names.file!;
    case "skill": return name ? "/" + name : t("New Skill");
    case "schedule": return name ? names.schedule! : t("New Schedule");
    case "builtInActions": return actionGroupTitle(name);
    case "serviceActions": return serviceNames[name] ?? t("Permissions");
    case "agentRepository": return name.split(/[\\/]/).filter(Boolean).at(-1) ?? names.agentRepository!;
    case "memory": return name === "SOUL.md" ? t("Personal Context") : names.memory!;
    default: return names[panel.type] ?? panel.type;
  }
};

function panelBody(props: PanelProps): ReactNode {
  const { panel, state, update, close, back, onError, notify } = props;
  const name = panel.value ?? "";
  const { profile } = panel;
  const push: Navigate = profile ? next => props.push({ ...next, profile }) : props.push;
  switch (panel.type) {
    case "settings": return <SettingsHome {...props} />;
    case "profile": return <ProfilePage {...props} id={name || state.profile.id} progress={props.profileProgress} />;
    case "profiles": return <Group>
      {row(t("Create New"), <Plus size={18} />, () => push({ type: "profileCreate" }), undefined, "settings.profileCreate")}
      {row(t("Open Existing"), <Folder size={18} />, () => void call("profileOpen", undefined).then(value => { if (value) { update(value); back(); } }, onError), undefined, "settings.profileOpen")}
    </Group>;
    case "profileCreate": return <ProfileCreationSheet onError={onError} created={value => { update(value); close(); }} />;
    case "profileRename": return <NameForm label={t("Profile name")} initial={state.profiles.find(item => item.id === panel.value)?.name ?? state.profile.name} onError={onError}
      save={async name => { update(await call("profileRename", { id: panel.value, name })); back(); }} />;
    case "models": return <Models {...props} compact={props.scopedModel} />;
    case "provider": {
      const provider = state.providers.find(item => item.id === name);
      return provider ? <Provider key={provider.id} provider={provider} login={props.login} refresh={props.updateProviders} push={push} back={back} notify={notify} onError={onError} /> : wait;
    }
    case "customProvider": return <CustomProvider key={name} provider={state.providers.find(item => item.id === name)} refresh={props.updateProviders} choose={props.choose} onError={onError} back={back} />;
    case "services": return <ServiceList selected={props.attached} {...props} />;
    case "actionPermissions": return <ActionSettingsView push={push} onError={onError} />;
    case "builtInActions": return <BuiltInActionSettingsView group={name} push={push} onError={onError} />;
    case "serviceActions": return <ServiceActionSettingsView id={name} onError={onError} />;
    case "remoteMCP": return <RemoteMCPPanel selected={props.attached} {...props} />;
    case "service": return <ServiceDetail id={name} conversation={props.current} selected={props.attached} {...props} />;
    case "serviceRename": return <ServiceNameForm id={name} {...props} />;
    case "websiteAccount": return <WebsiteAccountForm id={name} {...props} />;
    case "serviceImport": return <ServiceImportPanel {...props} opened={panel.proposal as ServiceImport | undefined} />;
    case "skillImport": return <SkillImportView {...props} proposal={panel.proposal as SkillImport} done={name => props.replace({ type: "skill", value: name, profile })} />;
    case "conversationImport": return <ConversationImportView {...props} proposal={panel.proposal as ConversationImport} done={props.imported} />;
    case "action": return <Action route={name} onError={onError} push={push} />;
    case "usage": return <ConversationUsagePanel id={name} agentName={state.conversations.find(item => item.id === name)?.agent?.name} onError={onError} />;
    case "files": return <Files {...props} push={push} profile={profile} path={name} />;
    case "conversationFiles": {
      const conversation = state.conversations.find(item => item.id === name);
      return <ConversationFilesSheet {...props} push={push} id={name} temporary={!conversation || conversation.temporary} running={conversation?.running} />;
    }
    case "executions": return <BackgroundExecutionsSheet conversation={name} jobs={state.conversations.find(item => item.id === name)?.executions ?? []} onError={onError} />;
    case "file": return <FileDetail key={JSON.stringify([name, panel.attachment?.id])}
      {...props} push={push} profile={profile} path={name} attachment={panel.attachment} />;
    case "fileEdit": return <FileEdit {...props} profile={profile} path={name} />;
    case "skills": return <Skills {...props} push={push} profile={profile} />;
    case "skill": return <SkillEditor {...props} profile={profile} name={name} />;
    case "memory": return <Memory {...props} profile={profile} name={name === "SOUL.md" ? "SOUL.md" : "MEMORY.md"} />;
    case "agents": return <AgentSettings state={state} push={push} onError={onError} />;
    case "agentModel": return <AgentDefaultModel endpoint={name} back={back} onError={onError} />;
    case "agentAdd": return <RemoteAgentCreation onAdded={endpoint => { if (name === "select") props.chooseAgent(endpoint); }} back={back} onError={onError} />;
    case "agentRepository": {
      const conversation = state.conversations.find(item => item.id === props.current);
      return props.current ? <GitRepositorySheet id={props.current} root={name} repository={conversation?.agent?.repositories.find(item => item.root === name)} busy={!!conversation?.running} onError={onError} back={back} /> : wait;
    }
    case "repositories": return <Repositories {...props} />;
    case "repositoryDetail": return <RepositoryDetail {...props} id={name} />;
    case "gitRepository": return <Form action={t("Connect")} busyAction={t("Connecting…")} onError={onError} submit={async field => {
      await call("repositoryClone", { origin: field("origin"), token: field("token"), commit: field("commit").trim().toLowerCase() || undefined });
      back();
    }}>
      <Field label={t("Git repository URL")} required name="origin" type="url" placeholder="https://github.com/owner/repository.git" />
      <Field label={t("Access token")} name="token" type="password" autoComplete="off" />
      <Field label={t("Commit (optional)")} name="commit" pattern="[0-9a-fA-F]{40}" spellCheck={false} placeholder={t("Full commit hash")} />
    </Form>;
    case "secrets": return <Secrets {...props} />;
    case "secret": return <SecretForm {...props} />;
    case "secretDetail": return <SecretEntryDetail {...props} id={name} />;
    case "schedules": return <Schedules {...props} />;
    case "schedule": return <ScheduleForm {...props} id={panel.value} />;
    case "rename": return <NameForm label={t("Title")} initial={props.conversationTitle} onError={onError} save={props.rename} />;
    case "browser": return <Form action={t("Open")} busyAction={t("Opening…")} onError={onError} submit={async field => {
      const address = field("url").trim();
      const url = external(address) ? address : /^\S+\.\S+$/.test(address) ? "https://" + address : "https://www.google.com/search?q=" + encodeURIComponent(address);
      await call("browserOpen", { url });
      close();
    }}><Field label={t("Address or search")} name="url" autoFocus placeholder={t("Search or enter a website")} required /></Form>;
    case "camera": return <CameraPanel capture={props.onCamera} onError={onError} />;
    case "authorization": return props.authorization ? <RequestCard request={props.authorization} onError={onError} respond={(id, answer) => call("respond", { id, answer })} /> : wait;
    case "map": {
      const rank = (id: string) => id === props.parent ? 0 : id === props.current ? 1 : 2;
      const lineage = state.conversations.filter(item => item.id === props.parent || item.id === props.current || item.parent === props.current).sort((a, b) => rank(a.id) - rank(b.id));
      const role = [t("Branched from"), t("This conversation"), t("Branch")];
      return lineage.length ? <div className="map-list">{lineage.map(item => <button type="button" className="icard map-card" data-role={rank(item.id)} aria-current={item.id === props.current || undefined} key={item.id} onClick={() => props.open(item.id)}>
        <small className="picker-help">{role[rank(item.id)]}</small>
        <span className="icard-line"><span className="dot" data-status={item.running ? "working" : item.unread ? "done" : "idle"} /><b className="ellipsis">{item.title}</b></span></button>)}
        {lineage.length === 1 && <p className="map-hint">{t("No branches yet. Choose Branch from here under any message to try a different direction; branches appear here.")}</p>}</div>
        : <Empty text={t("No conversation branches yet")} />;
    }
    case "about": return <Group>{features().map(([Feature, heading, description]) => <Row key={heading} text={heading} detail={description} icon={<Feature size={19} />} />)}</Group>;
    default: return <Empty text={t("This view is unavailable")} />;
  }
}

const panelSize = (panel: Panel): PanelSize => panel.type === "file" ? "large" : "regular";

export function PanelSheet({ stack, footer, leaving, ...props }: Omit<PanelProps, "panel" | "root"> & { stack: Panel[]; footer?: ReactNode; leaving?: boolean }) {
  const panel = stack.at(-1)!;
  const root = stack.length === 1;
  return <Sheet title={panelTitle(panel, props.state, props.serviceNames)} onClose={props.close} onBack={root ? undefined : props.back} size={panelSize(panel)} footer={footer} leaving={leaving}>
    <div key={panel.type + ":" + (panel.value ?? "")} className="panel-stack">{panelBody({ ...props, panel, root })}</div>
  </Sheet>;
}

export function SettingsPage({ stack, footer, leaving, ...props }: Omit<PanelProps, "panel" | "root"> & {
  stack: Panel[]; footer?: ReactNode; leaving?: boolean; category: (value: SettingsCategory) => void;
}) {
  const page = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [counts, setCounts] = useState<Partial<Record<SettingsCategory, string>>>({});
  const [counting, recount] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    let live = true;
    void Promise.all([call("services", undefined), call("repositoryList", undefined)]).then(([services, { repositories }]) => {
      if (live) setCounts({ services: String(services.length), repositories: String(repositories.filter(item => item.enabled).length) });
    }, props.onError);
    return () => { live = false; };
  }, [stack, props.state.profile.id, props.onError, counting]);
  const panel = stack.at(-1)!;
  const root = stack.length === 1;
  const category = stack[0]!.type;
  const close = props.close;
  const back = props.back;
  const nested = stack.length > 1;
  useEffect(() => {
    const element = page.current;
    const leave = nested ? back : close;
    const cancel = (event: Event) => { event.preventDefault(); leave(); };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector("dialog[open], .popover") || (event.target as Element).closest?.("select")) return;
      event.preventDefault();
      leave();
    };
    element?.addEventListener("cancel", cancel);
    document.addEventListener("keydown", key);
    return () => { element?.removeEventListener("cancel", cancel); document.removeEventListener("keydown", key); };
  }, [close, back, nested]);
  useEffect(() => { content.current?.scrollTo({ top: 0 }); }, [stack.length, panel.type, panel.value]);
  const previous = stack.at(-2);
  return <main className="settings-page" aria-label={t("Settings")} ref={page} data-testid="settings.page" data-leaving={leaving || undefined} inert={leaving}>
    <header className="settings-page-head">
      <Button aria-label={t("Close settings")} data-testid="settings.close" onClick={close}>{t("Done")}</Button>
      <div className="settings-title">
        <h1>{t("Settings")}</h1>
        <span className="settings-version" aria-label={t("OpenOx version")}>OpenOx {appPackage.version}</span>
      </div>
    </header>
    <div className="settings-layout">
      <nav className="settings-categories" aria-label={t("Settings categories")}>
        {settingsCategories.map(([id]) => <button key={id} type="button" className="settings-category" aria-current={category === id ? "page" : undefined}
          data-count={id === "repositories" && counts[id] !== undefined ? t("%lld on", Number(counts[id])) : counts[id]} data-testid={"settings.category." + id} onClick={() => props.category(id)}>{categoryLabels()[id]}</button>)}
      </nav>
      <div className="settings-content" ref={content}>
        <section key={stack.map(item => item.type + ":" + (item.value ?? "")).join("/")} className="settings-section" aria-labelledby="settings-section-title">
          <header className="settings-section-head">
            {previous && <TextButton className="settings-back" aria-label={t("Back")} onClick={props.back}><ArrowLeft size={15} />{panelTitle(previous, props.state)}</TextButton>}
            <h2 id="settings-section-title">{panelTitle(panel, props.state, props.serviceNames)}</h2>
          </header>
          {panelBody({ ...props, panel, root, recount })}
        </section>
      </div>
    </div>
    {footer}
  </main>;
}
