import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { applyLanguage, t } from "../../Windows/Renderer/L10n";
import { ArrowLeft, ArrowUpRight, BookOpen, Camera, ChevronRight, CircleAlert, CircleCheck, CircleStop, CircleX, Clipboard, CornerLeftUp, Ellipsis, FileText, Folder, GitBranch, Globe2, ImagePlus,
  PanelLeft, Pencil, Pin, SlidersHorizontal, Trash2 } from "lucide-react";
import type { AgentList, AgentModel, AppEvent, Attachment, Conversation, ConversationChild, FollowIntent, Message, ModelChoice, Request, SkillInvocation, Snapshot, StartupFailure, StartupRecovery, Thinking, StepSource, ProviderLogin } from "../../Windows/Shared/contracts";

import { call, copyText, errorText } from "../OxClient";
import { Cells } from "../UI/CellularAutomatonLoader";
import { hasUnsavedEdits, type Panel } from "../UI/SettingsComponents";
import { CompletionBanner, Toast, type Finished, type Notice } from "../UI/Toast";
import { OnboardingView, SetupCard } from "../Features/Onboarding/OnboardingView";
import { Transcript } from "../Features/Conversation/ConversationTranscriptViews";
import { type OpenFile } from "../Features/Conversation/ConversationMarkdown";
import { messageFilePath } from "../../Windows/Shared/files";
import { ConversationSidebar, QuickFind, type Summary } from "../Features/Conversation/ConversationSidebar";
import { ConversationComposer, type Draft, type DraftAttachment } from "../Features/Conversation/ConversationComposer";
import { websiteURL } from "../Features/Conversation/ConversationComposerModel";
import { UsageIcon, usageLabel } from "../Features/Conversation/ConversationUsageSheet";
import { ModelControls, effectiveThinking } from "../Features/Providers/ModelPickerContent";
import { AgentSelectionGroup, RemoteAgentModelPicker, agentModelChoice, agentThinking, draftAgent } from "../Features/Providers/AgentPickerSheet";
import { Button, ConfirmDialog, IconButton, MenuItem, menuKeys, Popover, prefersStill, type Confirmation } from "../UI/Surfaces";
import { PanelSheet, SettingsPage, type PanelProps } from "../Features/Settings/SettingsSheet";
import { Icon } from "../../Windows/Renderer/Icon";
import { Pill } from "../UI/Chip";

const startupTitle = (recovery: StartupRecovery) => {
  switch (recovery) {
    case "manual": return t("Ox Couldn't Open Your Data");
    case "updateBuild": return t("Update Ox to Continue");
    case "locateFolder": return t("Profile Folder Not Found");
    case "earlierPreview": return t("Profile From an Earlier Preview");
  }
};

type Outgoing = Pick<Message, "text" | "skill">;
type StartupChoice = { id: string; label: string; description: string; action: string };

function StartupFailureView({ failure, onRecover }: { failure: StartupFailure; onRecover: (operation: Promise<Snapshot | null>) => void }) {
  const name = failure.profile?.name;
  const choices: StartupChoice[] = [
    ...failure.recovery === "locateFolder" ? [{ id: "locate", label: t("Locate the folder"), description: t("Reconnect “%@” if it moved or was renamed.", name ?? ""), action: t("Locate Folder…") }] : [],
    ...failure.profiles.map(profile => ({ id: "switch:" + profile.id, label: t("Open “%@”", profile.name), description: t("Switch to this Profile instead."), action: t("Open Profile") })),
    { id: "open", label: t("Open an existing Profile folder"), description: t("Choose a Profile folder or Windows Profile backup on this PC."), action: t("Choose Folder…") },
    { id: "new", label: t("Create a new Profile"), description: t("Start fresh. Your other Profiles and folders stay as they are."), action: t("Create Profile") },
  ];
  const [selected, setSelected] = useState(choices[0]!.id);
  const [profileName, setProfileName] = useState("");
  const [problem, setProblem] = useState("");
  const choice = choices.find(item => item.id === selected) ?? choices[0]!;
  const ready = choice.id !== "new" || !!profileName.trim();
  const recover = (operation: Promise<Snapshot | null>) => {
    setProblem("");
    onRecover(operation.catch((failure: unknown) => { setProblem(errorText(failure)); throw failure; }));
  };
  const proceed = () => {
    if (!ready) return;
    if (choice.id === "locate") recover(call("profileLocate", undefined));
    else if (choice.id === "open") recover(call("profileOpen", undefined));
    else if (choice.id === "new") recover(call("profileCreate", { name: profileName.trim() }));
    else recover(call("profileSwitch", { id: choice.id.slice("switch:".length) }));
  };
  return <SetupCard label={startupTitle(failure.recovery)} title={startupTitle(failure.recovery)} testID="startup.status" actions={<>
    {failure.recovery !== "updateBuild" && <Button data-testid="startup.retry" onClick={() => recover(call("snapshot", undefined))}>{t("Try Again")}</Button>}
    <Button tone="primary" data-testid="startup.continue" disabled={!ready} onClick={proceed}>{choice.action}<Icon name="arrow" /></Button>
  </>}>
    <p className="setup-lead">{failure.message}</p>
    <div className="focus-choices" role="radiogroup" aria-label={t("How to continue")}>
      {choices.map(item => <button type="button" className="choice" key={item.id} role="radio" aria-checked={item.id === choice.id}
        data-testid={`startup.choice.${item.id}`} onClick={() => setSelected(item.id)}>
        <span className="mark mark-radio" />
        <span><b>{item.label}</b><small>{item.description}</small></span>
      </button>)}
    </div>
    {choice.id === "new" && <form className="field" onSubmit={event => { event.preventDefault(); proceed(); }}>
      <input aria-label={t("Profile name")} placeholder={t("Profile name")} autoFocus value={profileName} data-testid="startup.newProfileName"
        onChange={event => { setProfileName(event.target.value); setProblem(""); }} />
    </form>}
    {problem && problem !== failure.message && <p className="message-status" role="alert" data-testid="startup.problem">{problem}</p>}
  </SetupCard>;
}

type Surface = { kind: "none" } | { kind: "settings"; stack: Panel[] } | { kind: "sheet"; stack: Panel[] };
type ListMenu = { type: "conversation" | "attachments" | "children"; left: number; top?: number; bottom?: number; target?: Summary; childID?: string };
type ContextMenu = { type: "model" } | ListMenu;
const none: Surface = { kind: "none" };
const empty = (): Draft => ({ text: "", attachments: [], services: [], temporary: false, thinking: (localStorage.getItem("ox.thinking") ?? undefined) as Thinking | undefined });
const compactMedia = window.matchMedia("(max-width: 730px)");
const narrow = () => compactMedia.matches;
const order = (a: Summary, b: Summary) => Number(b.favorite) - Number(a.favorite) || b.updated - a.updated;
const preferences = window.matchMedia("(prefers-color-scheme: dark)");
const windowsFrame = navigator.userAgent.includes("Windows");
const childActivity = { running: () => [t("Running…"), <Cells size={15} animated />] as const, needsUser: () => [t("Needs you"), <CircleAlert size={17} />] as const,
  idle: () => [t("Done"), <CircleCheck size={17} />] as const, stopped: () => [t("Stopped"), <CircleStop size={17} />] as const, failed: () => [t("Failed"), <CircleX size={17} />] as const };
const stackOf = (surface: Surface) => surface.kind === "none" ? [] : surface.stack;
const withStack = (surface: Surface, stack: Panel[]): Surface => !stack.length || surface.kind === "none" ? none : { kind: surface.kind, stack };

function byID<T extends { id: string }>(list: T[], item: T) {
  return [...list.filter(value => value.id !== item.id), item];
}

const leaveAfter = (finish: () => void, duration: number) => {
  if (prefersStill()) { finish(); return false; }
  setTimeout(finish, duration);
  return true;
};

function Frame({ reduce, children }: { reduce: boolean; children: ReactNode }) {
  return <div className="app" data-reduce={reduce}>
    {windowsFrame && <div className="desktop-titlebar" aria-label={t("OpenOx window title")}>OpenOx</div>}
    {children}
  </div>;
}

export function RootView() {
  const [state, setState] = useState<Snapshot>();
  const stateRef = useRef<Snapshot>(undefined);
  const [conversation, setConversation] = useState<Conversation>();
  const [delegation, setDelegation] = useState<{ profile: string; parent: string; children: ConversationChild[] }>();
  const chatRef = useRef<Conversation>(undefined);
  const [draft, setDraft] = useState<Draft>(empty);
  const savedDrafts = useRef(new Map<string, Draft>());
  const [profileProgress, setProfileProgress] = useState<number>();
  const [confirming, setConfirming] = useState<Confirmation>();
  const [login, setLogin] = useState<ProviderLogin>();
  const [surface, setSurface] = useState<Surface>(none);
  const [menu, setMenu] = useState<ContextMenu>();
  const surfaceNow = useRef(surface);
  surfaceNow.current = surface;
  const menuNow = useRef(menu);
  menuNow.current = menu;
  const closingSurface = useRef<Surface>(undefined);
  const [leavingSurface, setLeavingSurface] = useState<Surface>();
  const [leavingMenu, setLeavingMenu] = useState<ContextMenu>();
  const dismissMenu = useCallback(() => {
    const captured = menuNow.current;
    if (!captured) return;
    if (leaveAfter(() => setMenu(current => current === captured ? undefined : current), 140)) setLeavingMenu(captured);
  }, []);
  const [finding, setFinding] = useState(false);
  const [renaming, setRenaming] = useState<Summary>();
  const [sidebar, showSidebar] = useState(!narrow());
  const [compact, setCompact] = useState(narrow);
  const [reduce, setReduce] = useState(() => localStorage.getItem("ox.reduceMotion") === "true");
  const [requestMap, setRequestMap] = useState<Record<string, Request[]>>({});
  const [busy, setBusy] = useState(false);
  const [agents, setAgents] = useState<AgentList>();
  const [refreshingAgents, setRefreshingAgents] = useState(false);
  const [outgoing, setOutgoing] = useState<Outgoing>();
  const lastSent = conversation?.messages.findLast(message => message.role === "user")?.text;
  useEffect(() => { if (outgoing && lastSent === outgoing.text) setOutgoing(undefined); }, [outgoing, lastSent]);
  const queuedCount = conversation?.queued?.length ?? 0;
  const queuedBefore = useRef(queuedCount);
  useEffect(() => { if (queuedCount > queuedBefore.current) setOutgoing(undefined); queuedBefore.current = queuedCount; }, [queuedCount]);
  const sentFrom = useRef(conversation?.id);
  useEffect(() => {
    if (sentFrom.current !== undefined && sentFrom.current !== conversation?.id) setOutgoing(undefined);
    sentFrom.current = conversation?.id;
  }, [conversation?.id]);
  const [selecting, setSelecting] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [finished, setFinished] = useState<Finished>();
  const dismissFinished = useCallback(() => setFinished(undefined), []);
  useEffect(() => setFinished(current => current?.id === conversation?.id ? undefined : current), [conversation?.id]);
  const [startup, setStartup] = useState<StartupFailure>();
  const [serviceNames, setServiceNames] = useState<Record<string, string>>({});
  const [serviceIcons, setServiceIcons] = useState<Record<string, string | undefined>>({});
  const parentID = conversation && !conversation.temporary ? conversation.id : undefined;
  const profileID = state?.profile.id;
  const unnamed = draft.services.filter(id => !(id in serviceNames)).join();
  const childRows = delegation && delegation.parent === parentID && delegation.profile === profileID ? delegation.children : [];
  const openID = conversation?.id;
  const openRunning = !!conversation?.running;
  const wasRunning = useRef(openRunning);
  useEffect(() => {
    if (wasRunning.current && !openRunning && openID && !openID.startsWith("temporary:")) void call("conversation", { id: openID }).catch(() => {});
    wasRunning.current = openRunning;
  }, [openID, openRunning]);
  const historyActivity = JSON.stringify(state?.conversations.map(({ id, title, running }) => [id, title, running]));
  const draftKey = conversation?.id ?? (draft.temporary ? "@temporary" : "@new");
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const form = useRef<HTMLTextAreaElement>(null);
  const menuElement = useRef<HTMLDivElement>(null);
  const menuAnchor = useRef<HTMLElement>(undefined);
  const menuByPointer = useRef(false);
  const [revealing, setRevealing] = useState(false);
  const selectVersion = useRef(0);
  const pendingSelection = useRef<number>(undefined);
  const gesture = useRef<{ x: number; y: number }>(undefined);
  const latest = useRef(new Map<string, Conversation>());
  const photos = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const picking = useRef<number>(undefined);
  const providerRevision = useRef(0);

  const error = useCallback((failure: unknown) => setNotice({ text: errorText(failure), tone: "error" }), []);
  const notify = useCallback((text: string) => setNotice({ text, tone: "status" }), []);
  const explain = useCallback((text: string) => setNotice({ text, tone: "status", seconds: 5 }), []);
  const dismiss = useCallback(() => setNotice(undefined), []);
  const chat = useCallback((value?: Conversation) => { chatRef.current = value; setConversation(value); }, []);
  const update = useCallback((value: Snapshot) => {
    if (stateRef.current && stateRef.current.profile.id !== value.profile.id) {
      selectVersion.current++;
      pendingSelection.current = undefined;
      setSelecting(false);
      chat(undefined);
      setDraft(empty());
      setRequestMap({});
      setFinished(undefined);
      latest.current.clear();
      savedDrafts.current.clear();
    }
    stateRef.current = value;
    setState(value);
  }, [chat]);
  const refresh = useCallback(() => call("snapshot", undefined).then(update, error), [update, error]);
  const updateProviders = useCallback((providers: Snapshot["providers"]) => {
    providerRevision.current++;
    setState(current => current && ({ ...current, providers }));
  }, []);

  const push = useCallback((next: Panel) => {
    setMenu(undefined);
    setSurface(current => current.kind === "none" ? { kind: "sheet", stack: [next] } : withStack(current, [...current.stack, next]));
  }, []);
  const close = useCallback(() => {
    const captured = surfaceNow.current;
    if (captured.kind === none.kind) return;
    closingSurface.current = captured;
    const finish = () => {
      setSurface(current => current === captured ? none : current);
      if (captured.kind === "settings") setTimeout(() => form.current?.focus({ preventScroll: true }), 30);
    };
    if (leaveAfter(finish, 180)) setLeavingSurface(captured);
  }, []);
  const back = useCallback(() => setSurface(current => withStack(current, stackOf(current).slice(0, -1))), []);
  const openPanel = useCallback((next: Panel) => { setMenu(undefined); setSurface({ kind: "sheet", stack: [next] }); }, []);
  const openSettings = useCallback((stack: Panel[] = [{ type: "settings" }]) => {
    setMenu(undefined);
    setFinding(false);
    setSurface({ kind: "settings", stack });
    if (narrow()) showSidebar(false);
  }, []);
  const focus = () => setTimeout(() => form.current?.focus({ preventScroll: true }), 30);

  const select = useCallback(async (id: string) => {
    const revision = ++selectVersion.current;
    setSurface(none);
    setMenu(undefined);
    setFinding(false);
    if (narrow()) showSidebar(false);
    pendingSelection.current = revision;
    setSelecting(true);
    try {
      const value = await call("conversation", { id });
      if (revision !== selectVersion.current) return;
      chat(latest.current.get(value.id)?.running ? latest.current.get(value.id) : value);
      void call("requests", { id: value.id }).then(list => {
        if (revision !== selectVersion.current) return;
        setRequestMap(previous => ({ ...previous, [value.id]: [...new Map([...list, ...previous[value.id] ?? []].map(item => [item.id, item])).values()] }));
      }, error);
      setDraft(savedDrafts.current.get(value.id) ?? { ...empty(), temporary: value.temporary ?? false, services: value.services, model: undefined, thinking: undefined });
      setState(current => current && ({ ...current, conversations: current.conversations.map(item => item.id === value.id ? { ...item, unread: false } : item) }));
    } catch (failure) { if (revision === selectVersion.current) error(failure); }
    finally {
      if (pendingSelection.current === revision) {
        pendingSelection.current = undefined;
        setSelecting(false);
      }
    }
  }, [chat, error]);

  useEffect(() => {
    const stop = window.ox.subscribe((event: AppEvent) => {
      if (event.type === "notice") { setNotice({ text: t(event.text), tone: event.error ? "error" : "status" }); return; }
      if (event.type === "confirm") {
        const { id, title, message, action, cancel } = event;
        setConfirming({ title: t(title), message: t(message), action: t(action), cancel: cancel && t(cancel), resolve: value => void call("confirmAnswer", { id, value }).catch(error) });
        return;
      }
      if (event.type === "state") { update(event.value); return; }
      if (event.type === "fileChanged") return;
      if (event.type === "login") { setLogin(event.value); return; }
      if (event.type === "profileProgress") { setProfileProgress(event.value); return; }
      if (event.type === "open") { void select(event.id); return; }
      if (event.type === "defaultModel") {
        setState(current => current && ({ ...current, selectedModel: event.model }));
        return;
      }
      if (event.type === "import") { setNotice(undefined); openPanel(event.value); return; }
      if (event.type === "share") {
        ++selectVersion.current;
        pendingSelection.current = undefined;
        setSelecting(false);
        void call("conversationClear", undefined).catch(error);
        chat(undefined);
        close();
        setDraft(current => ({ ...empty(), text: [current.text, event.text, event.url].filter(Boolean).join("\n"), attachments: [...current.attachments, ...(event.attachments ?? [])] }));
        focus();
        return;
      }
      if (event.type === "request") {
        const item = event.value;
        setRequestMap(current => ({ ...current, [item.conversation]: byID(current[item.conversation] ?? [], item) }));
        if (item.conversation === "@login") {
          if (item.status) setSurface(current => stackOf(current).at(-1)?.type === "authorization" ? withStack(current, stackOf(current).slice(0, -1)) : current);
          else push({ type: "authorization" });
        } else if (!item.status && item.conversation !== chatRef.current?.id) notify(item.title);
        return;
      }
      if (event.type === "speech") return;
      if (event.profile !== stateRef.current?.profile.id) return;
      if (event.type === "finished") {
        if (event.id !== chatRef.current?.id) setFinished({ id: event.id, title: event.title, body: event.body });
        return;
      }
      if (event.type === "serviceName") { setServiceNames(current => ({ ...current, [event.id]: event.name })); return; }
      if (event.type === "conversation") {
        latest.current.set(event.value.id, event.value);
        if (chatRef.current?.id !== event.value.id) return;
        if (chatRef.current.services.join("\n") !== event.value.services.join("\n")) setDraft(current => ({ ...current, services: event.value.services }));
        chat(event.value);
      } else if (event.type === "removed") {
        latest.current.delete(event.id);
        savedDrafts.current.delete(event.id);
        setFinished(current => current?.id === event.id ? undefined : current);
        setState(current => current && ({ ...current, conversations: current.conversations.filter(item => item.id !== event.id) }));
        if (chatRef.current?.id !== event.id) return;
        selectVersion.current++;
        chat(undefined);
        setDraft(savedDrafts.current.get("@new") ?? empty());
      } else {
        const value = event.value;
        setState(current => current && ({ ...current, conversations: byID(current.conversations, { ...value, unread: chatRef.current?.id === value.id ? false : value.unread }).sort(order) }));
      }
    });
    void call("snapshot", undefined).then(update, failure => call("startupStatus", undefined)
      .then(status => setStartup(status ?? { recovery: "manual", message: errorText(failure), profiles: [] }), () => setStartup({ recovery: "manual", message: errorText(failure), profiles: [] })));
    return stop;
  }, [chat, close, error, notify, push, select, update]);

  if (state) applyLanguage(state.preferences.locale);
  const appearance = state?.preferences.appearance ?? "system";
  useEffect(() => {
    const apply = () => {
      const root = document.documentElement;
      const theme = appearance === "dark" || appearance === "system" && preferences.matches ? "dark" : "light";
      if (root.dataset.theme && root.dataset.theme !== theme) {
        root.dataset.switching = "true";
        requestAnimationFrame(() => requestAnimationFrame(() => delete root.dataset.switching));
      }
      root.dataset.theme = theme;
      root.dataset.appearance = appearance;
    };
    window.ox.setWindowTheme(appearance);
    apply();
    preferences.addEventListener("change", apply);
    return () => preferences.removeEventListener("change", apply);
  }, [appearance]);

  useEffect(() => { localStorage.setItem("ox.reduceMotion", String(reduce)); }, [reduce]);
  useEffect(() => { savedDrafts.current.set(draftKey, draft); }, [draftKey, draft]);

  useEffect(() => {
    if (!state) return;
    void call("services", undefined).then(items => {
      setServiceNames(Object.fromEntries(items.map(service => [service.id, service.name])));
      setServiceIcons(Object.fromEntries(items.map(service => [service.id, service.icon])));
    }, error);
  }, [state?.profile.id, state?.preferences.onboarding, unnamed, openRunning, error]);

  const providerPanel = stackOf(surface).at(-1)?.type;
  const modelMenuOpen = menu?.type === "model";
  const surfaceKind = surface.kind;
  const agentView = conversation ? conversation.agent : draftAgent(agents, draft.agent, draft.temporary);
  const openEndpoint = conversation?.agent?.endpoint;
  const hasAgents = !!agents?.agents.length;
  useEffect(() => {
    if (!profileID) return;
    let live = true;
    void call("agents", undefined).then(value => { if (live) setAgents(value); }, error);
    return () => { live = false; };
  }, [profileID, surfaceKind, error]);
  const refreshAgents = useCallback(async (endpoint?: string) => {
    setRefreshingAgents(true);
    try { setAgents(await call("agentRefresh", { endpoint })); } catch (failure) { error(failure); } finally { setRefreshingAgents(false); }
  }, [error]);
  useEffect(() => { if (modelMenuOpen && hasAgents) void refreshAgents(); }, [modelMenuOpen, hasAgents, refreshAgents]);
  useEffect(() => { if (openEndpoint) void refreshAgents(openEndpoint); }, [openEndpoint, refreshAgents]);
  useEffect(() => {
    if (!profileID || providerPanel !== "models" && providerPanel !== "provider" && !modelMenuOpen) return;
    let active = true;
    const revision = providerRevision.current;
    void call("providers", undefined).then(providers => {
      if (active && revision === providerRevision.current && stateRef.current?.profile.id === profileID) updateProviders(providers);
    }, failure => { if (active) error(failure); });
    return () => { active = false; };
  }, [profileID, providerPanel, modelMenuOpen, updateProviders, error]);

  useEffect(() => {
    if (!parentID || !profileID) return;
    let current = true;
    void call("conversationChildren", { id: parentID }).then(children => {
      if (current) setDelegation({ profile: profileID, parent: parentID, children });
    }, failure => { if (current) error(failure); });
    return () => { current = false; };
  }, [parentID, profileID, historyActivity, requestMap, error]);

  useEffect(() => {
    const resized = () => { setCompact(narrow()); showSidebar(!narrow()); };
    compactMedia.addEventListener("change", resized);
    return () => compactMedia.removeEventListener("change", resized);
  }, []);

  useEffect(() => {
    if (!menu || menu.type === "model") return;
    const opener = menuAnchor.current;
    const pointer = menuByPointer.current;
    menuElement.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    return () => { if (!pointer && opener?.isConnected && !document.querySelector("dialog[open]")) opener.focus({ preventScroll: true }); };
  }, [menu]);

  const newConversation = useCallback(() => {
    selectVersion.current++;
    pendingSelection.current = undefined;
    setSelecting(false);
    void call("conversationClear", undefined).catch(error);
    chat(undefined);
    setDraft(savedDrafts.current.get("@new") ?? empty());
    setMenu(undefined);
    close();
    if (narrow()) showSidebar(false);
    focus();
  }, [chat, close, error]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) {
        if (event.key !== "Escape") return;
        if (menuNow.current) dismissMenu();
        else if (narrow() && !event.defaultPrevented && !document.querySelector("dialog[open]")) showSidebar(false);
        return;
      }
      const letter = event.key.toLowerCase();
      if (letter === "n") { event.preventDefault(); newConversation(); }
      if (letter === "k") { event.preventDefault(); setMenu(undefined); setFinding(true); }
      if (event.key === ",") { event.preventDefault(); openSettings(); }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [newConversation, openSettings, dismissMenu]);

  const attaching = draft.attachments.some(item => item.importing);
  const finishImport = (id: string, file?: Attachment) => {
    const settle = (items: DraftAttachment[]) => items.flatMap(item => item.id !== id ? [item] : file ? [file] : []);
    const apply = (value: Draft): Draft => ({ ...value, attachments: settle(value.attachments), editing: value.editing && { ...value.editing, attachments: settle(value.editing.attachments) } });
    const wanted = [...savedDrafts.current.values()].some(value => [...value.attachments, ...value.editing?.attachments ?? []].some(item => item.id === id));
    for (const [key, value] of savedDrafts.current) savedDrafts.current.set(key, apply(value));
    setDraft(apply);
    return wanted;
  };
  async function addFiles(list: FileList | File[]) {
    if (busy || selecting) return;
    const profileID = stateRef.current?.profile.id;
    const room = Math.max(0, 12 - draft.attachments.length);
    const imports = Array.from(list, file => ({ file, pending: { id: crypto.randomUUID(), name: file.name || "Image.png", mime: file.type, size: file.size, importing: true as const } }));
    if (imports.length > room) notify(t("You can attach up to 12 files to a message."));
    const accepted = imports.slice(0, room);
    setDraft(value => ({ ...value, attachments: [...value.attachments, ...accepted.map(item => item.pending)] }));
    await Promise.all(accepted.map(async ({ file, pending }) => {
      try {
        const attached = await window.ox.attach(file, profileID);
        if (!finishImport(pending.id, attached)) await call("attachmentDiscard", { id: attached.id });
      } catch (failure) { if (finishImport(pending.id)) error(failure); }
    }));
  }
  const pick = (input: HTMLInputElement | null) => { setMenu(undefined); picking.current = selectVersion.current; input?.click(); };
  const picked = (event: ChangeEvent<HTMLInputElement>) => {
    if (picking.current === selectVersion.current && event.target.files) void addFiles([...event.target.files]);
    picking.current = undefined;
    event.target.value = "";
  };

  const openingFile = useRef({});
  const openFile: OpenFile = useCallback((path, attachment) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) { error(t("This link cannot be opened.")); return; }
    if (attachment) { push({ type: "file", value: path.replace(/^\//, ""), attachment }); return; }
    const value = messageFilePath(path, chatRef.current?.id);
    const conversation = chatRef.current?.id;
    const check = openingFile.current = {};
    void call("fileExists", { path: value }).catch(() => true).then(found => {
      if (openingFile.current !== check || chatRef.current?.id !== conversation) return;
      if (found) push({ type: "file", value });
      else explain(t("This file was removed."));
    });
  }, [error, explain, push]);

  const openSource = (source: StepSource) => {
    switch (source.kind) {
      case "web": void call("openExternal", { url: source.value }).catch(error); break;
      case "conversation": void select(source.value); break;
      case "repository": openPanel({ type: "repositoryDetail", value: source.value }); break;
      case "file": openFile(source.value); break;
      case "results": break;
      default: openPanel({ type: source.kind, value: source.value });
    }
  };
  const connected = (choice: ModelChoice) => !!state?.providers.find(provider => provider.id === choice.provider)?.configured;
  const toggleModel = () => {
    if (!state?.providers.some(provider => provider.configured) && !agents?.agents.length) { openSettings([{ type: "models" }]); return; }
    setSurface(none);
    if (menuNow.current?.type === "model") dismissMenu();
    else setMenu({ type: "model" });
  };

  const resume = () => sendNow("Continue");
  const followUp = (intent: FollowIntent) => void sendNow(intent.message);
  async function sendNow(text: string) {
    if (!conversation?.model && !conversation?.agent || busy) return;
    if (conversation.model && !conversation.agent && !connected(conversation.model)) { toggleModel(); return; }
    setOutgoing({ text });
    try {
      const result = await call("send", { id: conversation.id, text, temporary: !!conversation.temporary, model: conversation.agent ? undefined : conversation.model,
        thinking: effectiveThinking(state!, conversation.agent ? undefined : conversation.model, conversation.thinking), services: conversation.services, attachments: [] });
      if (chatRef.current?.id === result.id) chat(latest.current.get(result.id)?.running ? latest.current.get(result.id) : result);
    } catch (failure) { setOutgoing(undefined); error(failure); }
  }

  async function rerun(editing: NonNullable<Draft["editing"]>, text: string) {
    if (!conversation || !text.trim()) return;
    const source = conversation.id, revision = selectVersion.current;
    setBusy(true);
    try {
      const result = await call("rerun", { id: source, entry: editing.entry, text });
      savedDrafts.current.delete(source);
      setState(current => current && ({ ...current, conversations: current.conversations.filter(item => item.id !== source) }));
      if (revision !== selectVersion.current) return;
      chat(latest.current.get(result.id) ?? result);
      setDraft({ ...empty(), temporary: result.temporary ?? false, services: result.services, model: undefined, thinking: undefined, text: editing.text, attachments: editing.attachments });
      focus();
    } catch (failure) { error(failure); } finally { setBusy(false); }
  }

  async function send(event?: FormEvent, chosen?: SkillInvocation, argument = "") {
    event?.preventDefault();
    if (pendingSelection.current !== undefined || busy || attaching || (!chosen && !draft.text.trim() && !draft.attachments.length)) return;
    if (draft.editing) return rerun(draft.editing, draft.text);
    const website = !chosen && !draft.attachments.length ? websiteURL(draft.text) : undefined;
    if (website) return openWebsite(website);
    const active = agentView ? undefined : draft.model ?? conversation?.model ?? state?.selectedModel;
    if (!agentView && (!active || !connected(active))) { toggleModel(); return; }
    setBusy(true);
    let skill = chosen, text = chosen ? argument : draft.text;
    const command = chosen ? null : /^\/(\S+)([\s\S]*)$/.exec(draft.text);
    if (command) {
      const skills = await call("skills", undefined).catch(() => []);
      skill = skills.find(item => item.source !== "system" && item.name.toLowerCase() === command[1]!.toLowerCase());
      if (skill) text = command[2]!.trim();
    }
    const agent = conversation || draft.agent === undefined ? undefined : agentView ? draft.agent : null;
    return submit({ text, skill }, () => call("send", { id: conversation?.id, text, skill: skill?.name, temporary: draft.temporary, model: active, agent,
        thinking: effectiveThinking(state!, active, draft.thinking ?? conversation?.thinking), services: draft.services, attachments: draft.attachments }));
  }

  async function openWebsite(url: string) {
    if (pendingSelection.current !== undefined || busy) return;
    setBusy(true);
    const model = draft.model ?? conversation?.model ?? state?.selectedModel;
    return submit({ text: url }, () => call("websiteOpen", { id: conversation?.id, url, temporary: draft.temporary, model,
      thinking: model && effectiveThinking(state!, model, draft.thinking ?? conversation?.thinking), services: draft.services }));
  }

  async function submit(message: Outgoing, admit: () => Promise<Conversation>) {
    const revision = selectVersion.current;
    setOutgoing(message);
    setDraft(current => ({ ...current, text: "", attachments: [] }));
    try {
      const result = await admit();
      if (savedDrafts.current.get(result.id) === draft) savedDrafts.current.delete(result.id);
      if (draftKey.startsWith("@") || savedDrafts.current.get(draftKey) === draft) savedDrafts.current.delete(draftKey);
      if (revision !== selectVersion.current) return;
      chat(latest.current.get(result.id) ?? result);
      setDraft({ ...empty(), temporary: result.temporary ?? false, services: result.services, model: undefined, thinking: undefined });
      focus();
    } catch (failure) { setDraft(current => current.text || current.attachments.length ? current : { ...current, text: draft.text, attachments: draft.attachments }); setOutgoing(undefined); error(failure); } finally { setBusy(false); }
  }
  const toggleService = (id: string) => {
    const services = draft.services.includes(id) ? draft.services.filter(value => value !== id) : [...draft.services, id];
    setDraft(current => ({ ...current, services }));
    if (conversation) void call("conversationOptions", { id: conversation.id, services }).then(chat, error);
  };
  const attachMention = (id: string) => {
    setDraft(current => ({ ...current, text: current.text.slice(0, current.text.lastIndexOf("@")) }));
    if (!draft.services.includes(id)) toggleService(id);
    focus();
  };
  const removeService = async (id: string, kind: "web" | "api" | "mcp" | "device") => {
    const route = draftKeyRef.current;
    const scope = stateRef.current?.profile.id;
    if (!await call("serviceRemove", { id, conversation: conversation?.id })) return false;
    const detached = kind === "mcp" || !(await call("services", undefined)).some(service => service.id === id);
    if (detached && route === draftKeyRef.current && scope === stateRef.current?.profile.id) {
      setDraft(current => ({ ...current, services: current.services.filter(service => service !== id) }));
    }
    return true;
  };
  const finishModelChoice = (model: ModelChoice) => {
    setDraft(current => ({ ...current, model: conversation ? undefined : model }));
    setMenu(undefined);
    setSurface(current => current.kind === "settings" ? current : none);
    focus();
  };
  const choose = (model: ModelChoice) => {
    if (conversation) void call("conversationOptions", { id: conversation.id, model }).then(value => { chat(value); finishModelChoice(model); }, error);
    else void call("modelDefault", { model }).then(value => { update(value); finishModelChoice(model); }, error);
  };
  const thinking = (level: Thinking) => {
    localStorage.setItem("ox.thinking", level);
    setDraft(current => ({ ...current, thinking: level }));
    if (conversation) void call("conversationOptions", { id: conversation.id, thinking: level }).then(chat, error);
  };
  const chooseAgent = (endpoint: string | null) => {
    if (conversation) {
      if (endpoint && endpoint !== conversation.agent?.endpoint) void call("conversationAgent", { id: conversation.id, endpoint }).then(chat, error);
      return;
    }
    setDraft(current => ({ ...current, agent: endpoint ? { endpoint } : null }));
  };
  const changeRemote = (change: { model?: AgentModel; thinking?: string }) => {
    if (!agentView) return;
    if (conversation) { void call("conversationAgent", { id: conversation.id, ...change }).then(chat, error); return; }
    setDraft(current => ({ ...current, agent: { endpoint: agentView.endpoint, ...current.agent, ...change } }));
  };
  const fork = (entry?: number) => {
    if (!conversation) return;
    void call("fork", { id: conversation.id, entry }).then(value => { void refresh(); void select(value.id); }, error);
  };
  const edit = (message: Message) => {
    if (message.parentEntry === undefined || attaching) return;
    const entry = message.parentEntry;
    setDraft(current => ({ ...current, text: message.text, attachments: [], editing: { entry, text: current.editing?.text ?? current.text, attachments: current.editing?.attachments ?? current.attachments } }));
    focus();
  };
  const withdraw = () => {
    if (!conversation) return;
    const { id } = conversation;
    void call("withdrawQueued", { id }).then(taken => {
      if (!taken) { notify(t("Ox already read your queued messages.")); return; }
      const restore = (current: Draft): Draft => {
        const { editing, ...rest } = current;
        const text = (editing?.text ?? current.text).trim();
        return { ...rest, text: [taken.text, text].filter(Boolean).join("\n\n"), attachments: [...taken.attachments, ...editing?.attachments ?? current.attachments] };
      };
      if (chatRef.current?.id === id) { setDraft(restore); focus(); }
      else savedDrafts.current.set(id, restore(savedDrafts.current.get(id) ?? empty()));
    }, error);
  };
  const chooseDefault = (model: ModelChoice) => void call("modelDefault", { model }).then(update, error);
  const leaveEdits = (leave: () => void) => {
    if (!hasUnsavedEdits()) { leave(); return; }
    void ask(t("Discard changes?"), t("Your edits haven't been saved."), t("Discard")).then(confirmed => { if (confirmed) leave(); });
  };
  const ask = (title: string, message: string, action: string) => new Promise<boolean>(resolve => setConfirming({ title, message, action, resolve }));
  const remove = async (target: Pick<Summary, "id">) => {
    setMenu(undefined);
    if (!await ask(t("Delete conversation?"), t("This permanently erases the conversation, its messages and its files from this PC. This can't be undone."), t("Delete"))) return;
    try {
      await call("remove", { id: target.id, confirmed: true });
      const updated = await call("snapshot", undefined);
      update(updated);
      if (chatRef.current?.id === target.id && !updated.conversations.some(item => item.id === target.id)) newConversation();
    } catch (failure) { error(failure); }
  };
  const rename = async (value: string) => {
    const key = renaming?.id ?? conversation?.id;
    if (!key) return;
    const saved = await call("rename", { id: key, title: value });
    if (chatRef.current?.id === key) chat(saved);
    void refresh();
    close();
  };

  const toast = notice && <Toast value={notice} onClose={dismiss} />;
  if (!state) return <Frame reduce={reduce}>
    {startup ? <StartupFailureView failure={startup} onRecover={operation => void operation.then(value => {
      if (!value) return;
      setStartup(undefined);
      update(value);
    }, () => {
      void call("startupStatus", undefined).then(status => status && setStartup(status), () => {});
    })} /> : <main className="setup-shell boot" aria-live="polite" data-testid="startup.loading"><Cells size={36} animated /></main>}
    {toast}
  </Frame>;

  if (!state.preferences.onboarding) return <Frame reduce={reduce}>
    <OnboardingView onDone={() => void call("preferences", { onboarding: true }).then(update, error)} />
    {toast}
  </Frame>;

  const model = agentView ? agentModelChoice(agentView) : draft.model ?? conversation?.model ?? state.selectedModel;
  const shownThinking = agentView ? agentThinking(agentView) : effectiveThinking(state, model, draft.thinking ?? conversation?.thinking);
  const accessNeeded = !agentView && !!model && !connected(model);
  const canChangeAgent = conversation ? !conversation.messages.length && !conversation.queued?.length && !conversation.running && !conversation.temporary : !draft.temporary;
  const running = busy || revealing || !!conversation?.running;
  const requests = conversation ? requestMap[conversation.id] ?? [] : [];
  const title = conversation?.title ?? t("New conversation");
  const parent = state.conversations.find(item => item.id === conversation?.parent);
  const hasThread = !!conversation?.messages.length || !!conversation?.running;
  const toggleTemporary = () => {
    if (!conversation && savedDrafts.current.get(draftKey) === draft) savedDrafts.current.delete(draftKey);
    setDraft(current => ({ ...current, temporary: !current.temporary }));
  };
  const menuAt = (event: MouseEvent<HTMLElement>, type: ListMenu["type"], target?: Summary) => {
    const box = event.currentTarget.getBoundingClientRect();
    menuAnchor.current = event.currentTarget;
    menuByPointer.current = event.detail > 0 || event.type === "contextmenu";
    if (type !== "conversation") {
      setMenu({ type, left: Math.max(12, Math.min(innerWidth - (type === "children" ? 332 : 252), box.left)), bottom: innerHeight - box.top + 8 });
      return;
    }
    const x = event.type === "contextmenu" ? event.clientX : box.right - 240;
    const y = event.type === "contextmenu" ? event.clientY : box.bottom + 6;
    setMenu({ type, target, left: Math.max(12, Math.min(innerWidth - 252, x)), top: Math.max(12, Math.min(innerHeight - 380, y)) });
  };
  const item = (name: string, icon: ReactNode, action: () => void, danger = false) => <MenuItem key={name} text={name} icon={icon} destructive={danger}
    onClick={() => { dismissMenu(); action(); }} />;
  const listMenu = menu?.type === "model" ? undefined : menu;
  const selectedChild = listMenu?.childID ? childRows.find(child => child.id === listMenu.childID) : undefined;
  const panelProps: Omit<PanelProps, "panel" | "root"> = {
    push, close: () => leaveEdits(close), back: () => leaveEdits(back), onError: error, notify, reduce, setReduce,
    onCamera: file => {
      const top = stackOf(surface).at(-1);
      if (top?.value !== String(selectVersion.current)) return;
      void addFiles([file]).then(() => { if (top.value === String(selectVersion.current)) { close(); focus(); } });
    },
    state, update, updateProviders, profileProgress, choose, changeThinking: thinking, thinking: shownThinking, localModel: draft.model ?? conversation?.model,
    scopedModel: !!conversation, attached: draft.services, serviceNames, toggle: toggleService, removeService, open: id => void select(id), replace: next => setSurface(current => withStack(current, [...stackOf(current).slice(0, -1), next])), imported: id => { close(); void refresh(); void select(id); }, rename,
    chooseAgent, conversationTitle: renaming?.title ?? title, parent: conversation?.parent, current: conversation?.id, authorization: requestMap["@login"]?.at(-1), login,
  };
  const conversationItems = (target: Summary) => {
    const current = target.id === conversation?.id;
    return <>
      {current && item(t("Models"), <SlidersHorizontal size={17} />, toggleModel)}
      {current && item(usageLabel(conversation?.fill), <UsageIcon size={17} />, () => openPanel({ type: "usage", value: target.id }))}
      {current && item(t("Files"), <Folder size={17} />, () => openPanel({ type: "conversationFiles", value: target.id }))}
      {current && item(t("Conversation Map"), <GitBranch size={17} />, () => openPanel({ type: "map" }))}
      {current && item(t("Copy"), <Clipboard size={17} />, () => void copyText(conversation?.messages.filter(message => message.role !== "tool").map(message => message.text).join("\n\n") ?? "").then(() => notify(t("Copied")), error))}
      {!target.temporary && item(target.favorite ? t("Unpin") : t("Pin"), <Pin size={17} />, () => void call("favorite", { id: target.id, value: !target.favorite }).then(value => {
        if (chatRef.current?.id === target.id) chat(value);
        void refresh();
      }, error))}
      {!target.temporary && item(t("Rename"), <Pencil size={17} />, () => { setRenaming(target); openPanel({ type: "rename" }); })}
      {!target.temporary && !target.running && item(t("Export"), <ArrowUpRight size={17} />, () => void call("conversationExport", { id: target.id }).then(done => { if (done) notify(t("Conversation exported")); }, error))}
      {item(t("Delete"), <Trash2 size={17} />, () => void remove(target), true)}
    </>;
  };
  const childItems = (menu: ListMenu) => selectedChild ? <>
    <MenuItem text={selectedChild.title} icon={<ArrowLeft size={17} />} onClick={() => setMenu({ ...menu, childID: undefined })} />
    {item(t("Open"), <ArrowUpRight size={17} />, () => void select(selectedChild.key))}
    {item(t("Delete"), <Trash2 size={17} />, () => void remove(selectedChild), true)}
  </> : childRows.map(child => {
    const [status, icon] = childActivity[child.state]();
    return <MenuItem key={child.id} text={child.title} detail={status} icon={icon} right={<ChevronRight size={15} />} aria-haspopup="menu" onClick={() => setMenu({ ...menu, childID: child.id })} />;
  });
  const attachmentItems = [
    item(t("Photos"), <ImagePlus size={17} />, () => pick(photos.current)),
    item(t("Camera"), <Camera size={17} />, () => openPanel({ type: "camera", value: String(selectVersion.current) })),
    item(t("Files"), <Folder size={17} />, () => pick(files.current)),
    item(t("Profile Files"), <FileText size={17} />, () => openPanel({ type: "files" })),
    item(t("Services"), <Globe2 size={17} />, () => { setDraft(current => /(?:^|\s)@\S*$/.test(current.text) ? current : { ...current, text: current.text + (!current.text || /\s$/.test(current.text) ? "@" : " @") }); focus(); }),
    item(t("Skills"), <BookOpen size={17} />, () => openPanel({ type: "skills" })),
    item(t("Import Conversation"), <ArrowUpRight size={17} />, () => void call("conversationImport", undefined).then(proposal => { if (proposal) openPanel({ type: "conversationImport", proposal }); }, error)),
  ];
  const menuLeaving = !!menu && leavingMenu === menu || undefined;
  const contextMenu = listMenu && <Popover className={"menu" + (listMenu.type === "children" ? " children-menu" : "")} leaving={menuLeaving} onDismiss={() => dismissMenu()} data-kind={listMenu.type} role="menu" ref={menuElement}
      aria-label={listMenu.type === "attachments" ? t("Attachments") : listMenu.type === "children" ? selectedChild?.title ?? t("Delegated conversations") : t("Conversation actions")}
      style={{ left: listMenu.left, top: listMenu.top, bottom: listMenu.bottom }} onKeyDown={event => menuKeys(event, () => dismissMenu())}>
      {listMenu.type === "attachments" ? attachmentItems : listMenu.type === "children" ? childItems(listMenu) : listMenu.target && conversationItems(listMenu.target)}
  </Popover>;
  const agentHeader = <AgentSelectionGroup list={agents} agent={agentView} canChange={canChangeAgent} choose={chooseAgent} add={() => openPanel({ type: "agentAdd", value: "select" })}
    refresh={() => void refreshAgents()} refreshing={refreshingAgents} />;
  const modelMenu = menu?.type === "model" && <Popover className="model-popover" leaving={menuLeaving} onDismiss={() => dismissMenu()} role="dialog" aria-label={t("Model and thinking")} data-testid="conversation.modelSelection"
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); dismissMenu(); } }}>
      {agentView ? <RemoteAgentModelPicker agent={agentView} header={agentHeader} change={changeRemote} />
        : <ModelControls state={state} active={model} thinking={shownThinking} choose={choose} changeThinking={thinking} settings={openSettings} header={canChangeAgent || hasAgents ? agentHeader : undefined} />}
  </Popover>;
  return <Frame reduce={reduce}>
    <div className="body" data-sidebar={sidebar ? "open" : "closed"} data-compact={compact}
      onTouchStart={event => {
        const point = event.touches[0];
        if (point && !(event.target as Element).closest("textarea,button,input,iframe")) gesture.current = { x: point.clientX, y: point.clientY };
      }} onTouchEnd={event => {
        const point = event.changedTouches[0], start = gesture.current;
        gesture.current = undefined;
        if (narrow() && point && start && Math.abs(point.clientY - start.y) < 45 && Math.abs(point.clientX - start.x) > 80) showSidebar(point.clientX > start.x);
      }}>
      {sidebar && compact && <div className="scrim" onClick={() => showSidebar(false)} />}
      <ConversationSidebar open={sidebar} state={state} current={conversation?.id} sending={busy || revealing} waiting={new Map(Object.entries(requestMap).flatMap(([id, list]) => { const open = list.find(request => !request.status); return open ? [[id, open.kind] as const] : []; }))} settingsOpen={surface.kind === "settings"}
        onNew={() => leaveEdits(newConversation)} onFind={() => { setMenu(undefined); setFinding(true); }} onSelect={id => leaveEdits(() => void select(id))}
        onSettings={() => surface.kind === "settings" && closingSurface.current !== surface ? leaveEdits(close) : openSettings()} onMenu={(event, target) => menuAt(event, "conversation", target)}
        menuTarget={listMenu?.type === "conversation" && menuAnchor.current?.closest(".sidebar") ? listMenu.target?.id : undefined} />
      {surface.kind === "settings" ? <SettingsPage {...panelProps} choose={chooseDefault} localModel={undefined} scopedModel={false} stack={surface.stack} footer={toast} leaving={leavingSurface === surface}
        category={category => leaveEdits(() => setSurface({ kind: "settings", stack: [{ type: category }] }))} /> :
      <main className="chat" aria-label={t("Conversation")} inert={sidebar && compact}>
        <header className="chat-head">
          <IconButton label={sidebar ? compact ? t("Close sidebar") : t("Hide sidebar") : t("Open sidebar")} data-testid="conversation.openSidebar" onClick={() => showSidebar(value => !value)}><PanelLeft size={18} /></IconButton>
          <button type="button" className="destination agent-title" data-testid="conversation.agentPicker" aria-label={t("%@ · Model", title)} onClick={toggleModel}>
            <h1 className="ellipsis">{title}</h1>
            <span className="scope" data-testid="conversation.agentName">{draft.temporary ? t("Temporary") : agentView?.name ?? t("This PC")}</span>
          </button>
          {conversation?.parent && <button type="button" className="parent-link" data-testid="conversation.children.parent" disabled={!parent} title={parent ? t("Open %@", parent.title) : t("Parent was deleted")} onClick={() => void select(conversation.parent!)}>
            <CornerLeftUp size={14} aria-hidden="true" /><span className="ellipsis">{parent ? t("From %@", parent.title) : t("Deleted conversation")}</span></button>}
          <div className="spacer" />
          {hasThread || busy
            ? <IconButton label={t("More")} data-testid="conversation.more" disabled={!conversation} aria-haspopup="menu" aria-expanded={listMenu?.type === "conversation"} onClick={event => menuAt(event, "conversation", conversation)}><Ellipsis size={18} /></IconButton>
            : <Pill className="temporary-toggle" aria-label={draft.temporary ? t("Turn off temporary conversation") : t("Start temporary conversation")} title={t("Temporary conversation")}
              aria-pressed={draft.temporary} data-testid="conversation.temporaryToggle" disabled={attaching} onClick={toggleTemporary}>
              <img className="temporary-icon" src={draft.temporary ? "temporary-checked.svg" : "temporary.svg"} alt="" />{t("Temporary")}</Pill>}
        </header>
        {accessNeeded && <button type="button" className="model-access" data-testid="conversation.modelAccess" onClick={toggleModel}><CircleAlert size={15} aria-hidden="true" />
          <span className="grow ellipsis">{t("%@ isn’t connected", model.name)}</span><span>{t("Choose a model")}</span><ChevronRight size={14} aria-hidden="true" /></button>}
        <Transcript conversation={conversation} notify={notify} sources={{ services: serviceNames, icons: serviceIcons, conversations: state.conversations, open: openSource }} requests={requests} outgoing={outgoing} onRevealing={setRevealing} onFile={openFile} onError={error} onFork={fork} onEdit={edit} onEditQueued={withdraw}
          onSkill={name => push({ type: "skill", value: name })} onFollow={followUp}
          onRetry={conversation ? () => void (conversation.ending?.kind === "failed" && conversation.ending.reason === "length" ? resume() : call("retry", { id: conversation.id }).catch(error)) : undefined}
          onResume={(conversation?.model || conversation?.agent) && !accessNeeded ? () => void resume() : undefined} onLogin={accessNeeded ? () => openSettings([{ type: "models" }]) : undefined}
          respond={(id, answer) => call("respond", { id, answer })} onDrop={files => void addFiles(files)}>
          <div className="empty-conversation">
            {!model ? <><h2>{t("Start a conversation")}</h2><Button tone="primary" onClick={toggleModel}>{t("Choose Model")}</Button></>
              : draft.temporary ? <><h2>{t("Temporary conversation")}</h2><p>{t("This conversation won’t be saved by Ox. Your selected model’s data policy still applies.")}</p></>
              : <Cells size={38} muted />}
          </div>
        </Transcript>
        <ConversationComposer onNotice={explain} onExecutions={() => conversation && openPanel({ type: "executions", value: conversation.id })} draft={draft} setDraft={setDraft} input={form} conversation={conversation} childRows={childRows} serviceNames={serviceNames} serviceIcons={serviceIcons}
          model={model} thinking={shownThinking} repositories={conversation?.agent?.repositories ?? []} onRepository={root => openPanel({ type: "agentRepository", value: root })} running={running} busy={busy} selecting={selecting} attaching={attaching} menu={menu?.type} modelMenu={modelMenu}
          onMenu={menuAt} onModel={toggleModel} onSend={send} onSkill={(skill, argument) => void send(undefined, skill, argument)} onWebsite={url => void openWebsite(url)} onExplore={() => { setDraft(current => ({ ...current, text: current.text.slice(0, current.text.lastIndexOf("@")) })); openPanel({ type: "services", attach: true }); }} onAttachService={attachMention} stopped={!!conversation?.ending}
          onStop={() => { if (conversation) void call("stop", { id: conversation.id }).catch(error); }} onFile={openFile} onService={id => openPanel({ type: "service", value: id })} onToggleService={toggleService}
          onError={error} onFiles={files => void addFiles(files)} locale={state.preferences.speechLocale} followUps={state.preferences.followUps} memoryIntentDisplays={state.memoryIntentDisplays} />
        <input type="file" aria-label={t("Photos")} accept="image/*,video/*" multiple ref={photos} hidden onChange={picked} />
        <input type="file" aria-label={t("Files")} multiple ref={files} hidden onChange={picked} />
      </main>}
    </div>
    {contextMenu}
    {surface.kind === "sheet" && <PanelSheet {...panelProps} stack={surface.stack} footer={toast} leaving={leavingSurface === surface} />}
    {finding && <QuickFind conversations={state.conversations} onOpen={id => leaveEdits(() => void select(id))} onClose={() => setFinding(false)} />}
    {confirming && <ConfirmDialog value={confirming} onDone={() => setConfirming(undefined)} />}
    {finished && <CompletionBanner value={finished} onClose={dismissFinished} onOpen={() => { dismissFinished(); leaveEdits(() => void select(finished.id)); }} />}
    {surface.kind === "none" && toast}
  </Frame>;
}
