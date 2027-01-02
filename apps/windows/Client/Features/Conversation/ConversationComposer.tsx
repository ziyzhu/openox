import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type MouseEvent, type ReactNode, type RefObject, type SetStateAction } from "react";
import { ChevronDown, GitBranch, Globe2, Pencil, Plus } from "lucide-react";
import type { AgentSelection, Attachment, Conversation, ConversationChild, ConversationRepository, ModelChoice, Service, Skill, SkillInvocation, Thinking } from "../../../Windows/Shared/contracts";
import { call, readableBytes } from "../../OxClient";
import { ServiceAvatar } from "../Services/ServiceAvatar";
import { serviceRank } from "../Services/ServiceListOrder";
import { Chip, Pill, RemovableChip } from "../../UI/Chip";
import { Button } from "../../UI/Surfaces";
import { BackgroundExecutionsChip } from "./BackgroundExecutionsChip";
import { useSpeechInput } from "./ConversationSpeechInput";
import { HoldToTalkButton, HoldToTalkStatus, HoldToTalkWaveform, SpeechCancelButton } from "./HoldToTalk";
import type { OpenFile } from "./ConversationMarkdown";
import { AttachmentThumbnail } from "../Files/FileThumbnail";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { dictationSeparator, websiteAddress, websiteQuery, websiteSuggestions, websiteURL } from "./ConversationComposerModel";
import { thinkingName } from "../Providers/ModelPickerContent";
import { GitRepositoryChips } from "./GitRepositoryChip";
import { t } from "../../../Windows/Renderer/L10n";

export type DraftAttachment = Attachment & { importing?: true };
export type Draft = { text: string; attachments: DraftAttachment[]; services: string[]; temporary: boolean; model?: ModelChoice; thinking?: Thinking; agent?: AgentSelection | null; editing?: { entry: number; text: string; attachments: DraftAttachment[] } };

const pickers = {
  services: { id: "conversation.mention." },
  skills: { id: "conversation.slash." },
  websites: { id: "conversation.websiteSuggestion." },
};
type PickerRow = { id: string; title: string; icon?: string; detail?: string; select: () => void };

const rank = (service: Service) => serviceRank(service.id.replace(/^[a-z]+:/, ""));
const mentionIn = (text: string) => /(?:^|\s)@([^\s@]*)$/.exec(text)?.[1];
const slashIn = (text: string) => /^\/(\S*)$/.exec(text)?.[1];

function ComposerPicker({ kind, rows, highlighted, onHighlight, onExplore }: {
  kind: keyof typeof pickers; rows?: PickerRow[]; highlighted: number; onHighlight: (index: number) => void; onExplore: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [highlighted]);
  return <div className="composer-picker" data-kind={kind} data-testid={"conversation.picker." + kind} onMouseDown={event => event.preventDefault()}>
    {kind === "services" && <button type="button" className="composer-picker-head" data-testid="conversation.attach.explore" onClick={onExplore}>{t("Services")}<Globe2 size={16} aria-hidden="true" /></button>}
    <div ref={list} id="composer-picker" role="listbox" aria-label={kind === "services" ? t("Services") : kind === "skills" ? t("Skills") : t("Websites")} className="composer-picker-list">
      {rows?.map((row, index) => <button type="button" key={row.id} id={"composer-picker-" + index} role="option" tabIndex={-1} aria-selected={index === highlighted} className="composer-picker-row"
        data-testid={pickers[kind].id + row.id} onMouseMove={() => { if (index !== highlighted) onHighlight(index); }} onClick={row.select}>
        {kind === "services" && <ServiceAvatar icon={row.icon} size={20} id={row.id} />}{kind === "websites" && <Globe2 size={17} aria-hidden="true" />}<span className="ellipsis">{row.title}</span>{row.detail && <small className="ellipsis">{row.detail}</small>}</button>)}
      {kind === "services" && rows && !rows.length && <p className="composer-picker-empty">{t("No services found")}</p>}
    </div>
  </div>;
}

export function ConversationComposer({ draft, setDraft, input, conversation, childRows, serviceNames, serviceIcons, model, thinking, repositories, onRepository, running, busy, selecting, attaching, menu, modelMenu,
  onMenu, onModel, onSend, onStop, onFile, onService, onToggleService, onError, onFiles, locale, followUps, memoryIntentDisplays, stopped, onSkill, onExplore, onAttachService, onExecutions, onWebsite, onNotice }: {
  draft: Draft; setDraft: Dispatch<SetStateAction<Draft>>; input: RefObject<HTMLTextAreaElement | null>; conversation?: Conversation; childRows: ConversationChild[];
  serviceNames: Record<string, string>; serviceIcons: Record<string, string | undefined>; model?: ModelChoice; thinking?: Thinking; repositories: ConversationRepository[]; onRepository: (root: string) => void; running: boolean; busy: boolean; selecting: boolean; attaching: boolean; menu?: string; modelMenu: ReactNode;
  onMenu: (event: MouseEvent<HTMLElement>, type: "attachments" | "children") => void; onModel: () => void; onSend: (event?: FormEvent) => Promise<void>;
  onFile: OpenFile; onService: (id: string) => void; onToggleService: (id: string) => void; onError: (error: unknown) => void; onFiles: (files: FileList) => void; locale: string; followUps: boolean; memoryIntentDisplays: number; stopped?: boolean; onStop: () => void;
  onSkill: (skill: SkillInvocation, argument: string) => void; onExplore: () => void; onAttachService: (id: string) => void; onExecutions: () => void; onWebsite: (url: string) => void; onNotice: (text: string) => void;
}) {
  const composer = useRef<HTMLFormElement>(null);
  const speech = useSpeechInput({ draft: draft.text, locale, empty: !draft.editing && !draft.text.trim() && !draft.attachments.length, onNotice, onError,
    onDraft: text => setDraft(current => ({ ...current, text })), onSend: () => void onSend() });
  const speaking = speech.state.type !== "idle";
  const shown = speaking ? draft.text + dictationSeparator(draft.text, speech.transcript) + speech.transcript : draft.text;
  useLayoutEffect(() => {
    const field = input.current!;
    field.style.height = "0";
    field.style.height = Math.min(200, Math.max(24, field.scrollHeight)) + "px";
  }, [shown, input]);
  useEffect(() => speech.cancel, [conversation?.id, speech.cancel]);
  const [services, setServices] = useState<Service[]>();
  const [matches, setMatches] = useState<string[]>();
  const [skills, setSkills] = useState<Skill[]>();
  const [sites, setSites] = useState<string[]>([]);
  const [focused, setFocused] = useState(false);
  const [highlighted, setHighlighted] = useState(0);
  const [dismissed, setDismissed] = useState<string>();
  const mention = draft.editing ? undefined : mentionIn(draft.text);
  const slash = draft.editing ? undefined : slashIn(draft.text);
  const plain = !draft.editing && mention === undefined && slash === undefined && !draft.attachments.length;
  const website = plain ? websiteURL(draft.text) : undefined;
  const websiteTerm = plain && focused ? websiteQuery(draft.text) : undefined;
  const websites = websiteTerm ? websiteSuggestions(websiteTerm, sites) : [];
  const kind = mention !== undefined ? "services" : slash !== undefined ? "skills" : websites.length ? "websites" : undefined;
  const importable = !conversation && !draft.temporary && !draft.text && !draft.attachments.length && !draft.services.length && !!model;
  const importMemoryShown = useRef(false);
  const showsImportMemory = importable && (importMemoryShown.current || memoryIntentDisplays < 3);
  useEffect(() => {
    if (conversation) { importMemoryShown.current = false; return; }
    if (!importable || importMemoryShown.current || memoryIntentDisplays >= 3) return;
    importMemoryShown.current = true;
    void call("memoryIntentShown", undefined).catch(onError);
  }, [conversation, importable, memoryIntentDisplays, onError]);
  useEffect(() => {
    if (kind === "services") void call("services", undefined).then(setServices, onError);
    if (kind === "skills") void call("skills", undefined).then(setSkills, onError);
  }, [kind, onError]);
  useEffect(() => { if (focused) void call("visitedSites", undefined).then(setSites, () => {}); }, [focused]);
  useEffect(() => { setHighlighted(/^\/|@[^\s@]*$/.test(draft.text) ? 0 : -1); setDismissed(current => current === draft.text ? current : undefined); }, [draft.text]);
  const query = (mention ?? slash ?? "").toLowerCase();
  const term = kind === "services" ? query.trim() : "";
  useEffect(() => {
    if (!term) { setMatches(undefined); return; }
    let active = true;
    const timer = setTimeout(() => void call("serviceSearch", { query: term }).then(found => { if (active) setMatches(found.map(match => match.id)); }, onError), 120);
    return () => { active = false; clearTimeout(timer); };
  }, [term, onError]);
  const suggested = services && (term ? matches?.flatMap(id => services.filter(service => service.id === id)) : services.toSorted((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)));
  const rows: PickerRow[] | undefined = kind === "services" ? suggested?.filter(service => service.enabled !== false && !draft.services.includes(service.id)).slice(0, 40).map(service => ({ id: service.id, title: service.name, icon: service.icon, select: () => onAttachService(service.id) }))
    : kind === "skills" ? skills?.filter(skill => skill.source !== "system" && skill.name.toLowerCase().includes(query))
      .map(skill => ({ id: skill.name, title: "/" + skill.name, detail: skill.description, select: () => onSkill(skill, "") }))
    : kind === "websites" ? websites.map(site => ({ id: site, title: site, select: () => onWebsite(websiteAddress(site)!) })) : undefined;
  const picking = !!kind && !speaking && dismissed !== draft.text && !menu && (kind === "services" || !!rows?.length);
  const canSend = !!draft.text.trim() || !!draft.attachments.length;
  const stopping = running && !draft.editing && (!canSend || attaching);
  const needing = childRows.filter(child => child.state === "needsUser").length;
  const last = conversation?.messages.at(-1);
  const latestReply = last?.role === "assistant" && !!last.text && !stopped;
  const fill = (text: string) => { setDraft(current => ({ ...current, text })); input.current?.focus(); };
  const importMemory = () => onSkill({ name: "onboard", description: "", source: "system" }, "Import memory to Ox");
  const shortcuts: [string, string][] = busy ? [] : latestReply && !running && followUps && !conversation?.follow ? [[t("Explain more"), t("Could you explain that in more detail?")], [t("Summarize"), t("Summarize the key points.")]] : [];
  const cancelEdit = () => setDraft(({ editing, ...current }) => ({ ...current, text: editing?.text ?? current.text, attachments: editing?.attachments ?? current.attachments }));
  const executions = conversation?.executions ?? [];
  const chips = repositories.length > 0 || childRows.length > 0 || executions.length > 0 || draft.services.length > 0 || draft.editing || draft.attachments.length > 0;
  const shortcutRow = (!!shortcuts.length || showsImportMemory && !busy) && <div className="composer-shortcuts" role="group" aria-label={t("Message shortcuts")} data-covered={canSend || picking || menu === "attachments" || menu === "model" || undefined}>
      {shortcuts.map(([label, text]) => <Chip key={label} data-testid="conversation.followUp" onClick={() => fill(text)}>
        {label}</Chip>)}
      {showsImportMemory && !busy && <Chip data-testid="conversation.importMemory" onClick={importMemory}>{t("Import memory to Ox")}</Chip>}
    </div>;
  return <div className="composer-wrap">
    <form className="composer" ref={composer} data-speaking={speaking || undefined} data-testid="conversation.composer" onSubmit={event => void onSend(event)}>
      {speaking && <HoldToTalkStatus speech={speech} />}
      {picking && <ComposerPicker kind={kind} rows={rows} highlighted={highlighted} onHighlight={setHighlighted} onExplore={onExplore} />}
      {(shortcutRow || chips) && <div className="composer-above">{shortcutRow}{chips && <div className="float-chips">
        <GitRepositoryChips repositories={repositories} open={onRepository} />
        {childRows.length > 0 && <RemovableChip icon={<GitBranch size={14} />} text={t("Conversations")} count={childRows.length} aria-haspopup="menu" aria-expanded={menu === "children"}
          aria-label={needing ? t("%@, %lld need you", childRows.length === 1 ? t("1 delegated conversation") : t("%lld delegated conversations", childRows.length), needing) : childRows.length === 1 ? t("1 delegated conversation") : t("%lld delegated conversations", childRows.length)} onClick={event => onMenu(event, "children")} />}
        {executions.length > 0 && <BackgroundExecutionsChip jobs={executions} onOpen={onExecutions} />}
        {draft.services.map(id => <RemovableChip key={id} icon={<ServiceAvatar icon={serviceIcons[id]} size={16} id={id} />} text={serviceNames[id] ?? id.split(":").at(-1)!} onClick={() => onService(id)}
          removeLabel={t("Detach %@", serviceNames[id] ?? id)} onRemove={() => onToggleService(id)} />)}
        {draft.editing && <RemovableChip icon={<Pencil size={14} />} text={t("Editing message")} removeLabel={t("Cancel editing")} onRemove={cancelEdit} />}
        {draft.attachments.map(file => <RemovableChip key={file.id} icon={file.importing ? <span className="attachment-thumbnail"><Cells size={16} animated /></span> : <AttachmentThumbnail file={file} />}
          text={file.name} detail={readableBytes(file.size)} aria-label={file.importing ? t("Attaching %@", file.name) : undefined} aria-busy={file.importing} data-testid={"conversation.composer.file." + file.name}
          disabled={file.importing} onClick={() => onFile(file.id, file)}
          removeLabel={t("Remove %@", file.name)} removeDisabled={busy} onRemove={() => {
            setDraft(current => ({ ...current, attachments: current.attachments.filter(item => item.id !== file.id) }));
            if (!file.importing) void call("attachmentDiscard", { id: file.id }).catch(onError);
          }} />)}
      </div>}</div>}
      <div className="composer-message-row">
        <textarea ref={input} aria-label={t("Message")} data-testid="conversation.input" rows={1} value={shown} disabled={selecting} readOnly={speaking}
          aria-controls={picking ? "composer-picker" : undefined} aria-activedescendant={picking && rows?.length && highlighted >= 0 ? "composer-picker-" + highlighted : undefined}
          placeholder={speaking ? "" : draft.editing ? t("Edit message") : draft.temporary ? t("Message without saving") : t("Ask Ox anything")}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onChange={event => setDraft(current => ({ ...current, text: event.target.value }))}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (speaking) {
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); speech.cancel(); }
              if (event.key === "Enter" && !event.repeat) { event.preventDefault(); speech.finish(); }
              return;
            }
            if (picking && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setDismissed(draft.text); return; }
            if (picking && rows?.length) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setHighlighted(highlighted < 0 ? event.key === "ArrowDown" ? 0 : rows.length - 1 : (highlighted + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length); return; }
              if (highlighted >= 0 && (event.key === "Enter" && !event.shiftKey || event.key === "Tab") && !event.repeat) { event.preventDefault(); rows[highlighted]?.select(); return; }
            }
            if (draft.editing && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelEdit(); return; }
            if (event.key === "Enter" && !event.shiftKey && !event.repeat) { event.preventDefault(); void onSend(); }
          }} onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); onFiles(event.clipboardData.files); } }} />
      </div>
      <div className="composer-row">
        {speaking ? <SpeechCancelButton speech={speech} /> : <Pill className="composer-add" aria-label={t("Add attachment")} aria-haspopup="menu" aria-expanded={menu === "attachments"} data-testid="conversation.attach"
          disabled={busy || selecting} onClick={event => onMenu(event, "attachments")}><Plus size={17} /></Pill>}
        <HoldToTalkButton speech={speech} composer={composer} disabled={busy || selecting || attaching} onBegin={() => input.current?.focus()} />
        {speaking && <HoldToTalkWaveform speech={speech} />}
        <div className="composer-send-controls">
          <div className="composer-model">
            <Pill aria-label={t("Choose model")} aria-haspopup="dialog" aria-expanded={menu === "model"} data-testid="conversation.modelButton"
              title={model ? model.name + " · " + model.provider : t("Choose a model from your connected provider")} onClick={onModel}>
              <span className="ellipsis">{model?.name ?? t("Choose model")}{thinking ? " " + thinkingName(thinking) : ""}</span><ChevronDown size={14} aria-hidden="true" />
            </Pill>
            {modelMenu}
          </div>
          {stopping ? <Button aria-label={t("Stop")} data-testid="conversation.stop" disabled={!conversation}
            onClick={event => { if (event.detail < 2) onStop(); }}><span className="stop-mark" aria-hidden="true" />{t("Stop")}</Button>
            : <Button type="submit" tone="primary" aria-label={website ? t("Open website") : running ? t("Queue message") : t("Send message")} data-testid={website ? "conversation.openWebsite" : "conversation.send"}
            disabled={!canSend || busy || selecting || attaching}>{website ? t("Open") : running ? t("Queue") : t("Send")}</Button>}
        </div>
      </div>
    </form>
  </div>;
}
