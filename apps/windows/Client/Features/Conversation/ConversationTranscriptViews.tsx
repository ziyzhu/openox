import { useMemo, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, Check, ChevronRight, CircleAlert, CircleX, Clipboard, CornerDownRight, FileQuestion, GitBranch, Pencil, Shrink, Wrench } from "lucide-react";
import { AttachmentThumbnail } from "../Files/FileThumbnail";
import type { Attachment, Conversation, FollowIntent, Message, QueuedMessage, Request, SkillInvocation, TurnEnding } from "../../../Windows/Shared/contracts";
import { Icon } from "../../../Windows/Renderer/Icon";
import { call } from "../../OxClient";
import { useCopyFeedback } from "../../UI/CopyFeedback";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Chip } from "../../UI/Chip";
import { Button, IconButton, prefersStill, TextButton } from "../../UI/Surfaces";
import { ConversationFileResolver, Markdown, type OpenFile } from "./ConversationMarkdown";
import { FileMenuContext, useFileMenu } from "../Files/FileComponents";
import { InvocationRow, SourceChipList, uniqueSources, type Sources } from "./ConversationThinkingViews";
import { RequestAnswers, RequestCard, RequestIcon, requestOutcome } from "./RequestCard";
import { OxWorkingText, oxWorkingAccessibilityLabel } from "./OxWorkingText";
import { ShimmerText } from "./ShimmerText";
import { ShovelerView, shovelerOf } from "./ShovelerView";
import * as TranscriptWindow from "./TranscriptWindow";
import { t } from "../../../Windows/Renderer/L10n";

function AttachmentChip({ file, onOpen }: { file: Attachment; onOpen: OpenFile }) {
  const openMenu = useContext(FileMenuContext);
  if (file.deleted) return <Chip className="attachment-chip" disabled><FileQuestion size={14} /><span className="ellipsis">{t("Deleted file")}</span></Chip>;
  return <Chip className="attachment-chip" data-testid={"conversation.message.file." + file.id} onClick={() => onOpen(file.id, file)}
    onContextMenu={event => openMenu?.(event, { name: file.name, path: file.id, kind: "file", size: file.size, mime: file.mime })}>
    <AttachmentThumbnail file={file} /><span className="ellipsis">{file.name}</span>
  </Chip>;
}

const stopped = (message: Message) => !!message.failed && /request cancelled|operation was cancelled|was aborted|user denied/i.test(message.text);

function MessageSteps({ message, running, ...row }: { message: Message; running?: boolean; conversation: string; sources: Sources; shown?: string; onToggle: (id: string) => void; onError: (error: unknown) => void }) {
  const { shown, ...props } = row;
  const steps = message.steps ?? [];
  const recorded = steps.some(step => step.state === "failed") || message.role !== "tool" || !message.failed;
  return <>
    {!!message.omittedSteps && <p className="step-thinking" data-testid="conversation.trace.omitted">{t("Details omitted for %lld additional Actions.", message.omittedSteps)}</p>}
    {steps.map(step => <InvocationRow key={step.id} step={step} open={shown === step.id} stopped={stopped(message)} {...props} />)}
    {(!steps.length || !recorded) && (message.role === "tool" ? <StepRow message={message} /> : <div className="step-row" data-running={running || undefined}>
      <span className="step-dot" data-tone="info">{running ? <Cells size={12} animated /> : <Wrench size={13} />}</span><span className="ellipsis">{message.action}</span>
    </div>)}
  </>;
}

function StepRow({ message }: { message: Message }) {
  const tone = stopped(message) ? "idle" : message.failed ? "err" : "ok";
  const head = <>
    <span className="step-dot" data-tone={tone}>{tone === "ok" ? <Check size={14} /> : <CircleX size={14} />}</span>
    <span className="ellipsis">{message.action || t("Tool result")}</span>
  </>;
  if (!message.text.trim()) return <div className="step-row" data-testid="conversation.invocation">{head}</div>;
  return <details className="step-row" data-testid="conversation.invocation">
    <summary>{head}<Icon name="chevronDown" size={14} /></summary>
    <pre className="step-output">{message.text}</pre>
  </details>;
}

function RequestRow({ request }: { request: Request }) {
  const outcome = requestOutcome(request);
  return <details className="step-row" data-testid="conversation.request">
    <summary><span className="step-dot" data-tone="info"><RequestIcon request={request} /></span>
      <span className="ellipsis">{request.title}</span><span className="step-outcome ellipsis" title={outcome}>{outcome}</span><Icon name="chevronDown" size={14} /></summary>
    <div className="step-request">
      {request.detail && <p>{request.detail}</p>}
      {request.args !== undefined && <pre className="step-output">{JSON.stringify(request.args, null, 2)}</pre>}
      <RequestAnswers request={request} />
    </div>
  </details>;
}

function settle(text: string) {
  let cut = text;
  const space = cut.lastIndexOf(" ");
  if (space > cut.length - 24 && space > 0) cut = cut.slice(0, space);
  const link = cut.lastIndexOf("[");
  if (link >= 0 && cut.length - link < 400 && !/\]\([^)]*\)/.test(cut.slice(link)) && !/\][^(]/.test(cut.slice(link))) cut = cut.slice(0, link);
  for (const mark of ["**", "`"]) {
    const line = cut.slice(cut.lastIndexOf("\n") + 1);
    if (mark === "`" && line.startsWith("```")) continue;
    if (line.split(mark).length % 2 === 0) cut = cut.slice(0, cut.lastIndexOf(mark));
  }
  return cut;
}

const lastStream = { text: "", count: 0, at: 0 };
const resume = (text: string) => performance.now() - lastStream.at < 3000 && lastStream.count < text.length && lastStream.count > 0 &&
  text.startsWith(lastStream.text.slice(0, lastStream.count)) ? lastStream.count : text.length;

function useReveal(text: string, live: boolean, tail: boolean) {
  const [count, setCount] = useState(() => live ? 0 : tail ? resume(text) : text.length);
  if (live) Object.assign(lastStream, { text, count, at: performance.now() });
  const target = useRef(text.length);
  target.current = text.length;
  const streaming = useRef(live);
  streaming.current = live;
  const behind = count < text.length;
  useEffect(() => {
    if (!behind) return;
    if (prefersStill()) { setCount(target.current); return; }
    let frame = 0;
    let last = performance.now();
    const step = (now: number) => {
      const elapsed = Math.min(now - last, 64) / 1000;
      last = now;
      setCount(current => Math.min(target.current, current + Math.max(1, Math.ceil(streaming.current ? Math.max(140, (target.current - current) * 10) : Math.max(700, (target.current - current) * 7) * elapsed))));
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [behind]);
  return [behind ? settle(text.slice(0, count)) : text, behind] as const;
}

const sequenceHold = 1500;
const thinkingHold = 1200;
const completions = new Map<string, number>();

const thoughtSummary = (text: string, open: boolean) => {
  const heading = [...text.matchAll(/\*\*([^*\n]+)\*\*/g)].at(-1)?.[1];
  const finished = open ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
  return (heading ?? finished.trim().split(/\n+/).at(-1) ?? "").replace(/[*_`#>]/g, "").trim();
};

const thoughtFor = (milliseconds: number) => {
  const seconds = Math.max(1, Math.round(milliseconds / 1000));
  return seconds < 60 ? t("Thought for %lld seconds", seconds) : t("Thought for %lld min %lld seconds", Math.floor(seconds / 60), seconds % 60);
};

const isStep = (message: Message) => message.role === "tool" || (message.role === "assistant" && !message.text.trim() && !message.attachments?.length && !shovelerOf(message));

type Entry = { kind: "reasoning"; text: string; open: boolean } | { kind: "call"; label: string };
type Group = { kind: "group"; key: string; messages: Message[]; entries: Entry[]; requests: { at: number; request: Request }[]; start: number; live: boolean; files: Attachment[] };
type Compaction = { kind: "compaction"; key: string };
type Block = Group | { kind: "text"; key: string; message: Message } | { kind: "requests"; key: string; requests: Request[] } | Compaction;
type Segment = { kind: "user"; message: Message } | { kind: "agent"; key: string; blocks: Block[] } | { kind: "requests"; key: string; requests: Request[] } | Compaction;
type Phase = { live: false; label: string } | { live: true; label: string; pending: string[]; appeared: number; advanced: number; source: boolean };

const preview = (entry: Entry) => entry.kind === "reasoning" ? thoughtSummary(entry.text, entry.open) : entry.label;

function useStepLabel(live: boolean, idle: string, liveTarget: string, settledTarget: string, labels: string[]) {
  const now = Date.now();
  const phase = useRef<Phase>(live ? { live: true, label: liveTarget, pending: [], appeared: now, advanced: now, source: true } : { live: false, label: settledTarget });
  const [, render] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const seen = useRef(labels.length);
  const settled = useRef(settledTarget);
  settled.current = settledTarget;
  const set = (next: Phase) => { phase.current = next; render(count => count + 1); };
  const advance = () => {
    timer.current = undefined;
    const current = phase.current;
    if (!current.live) return;
    const at = Date.now();
    if (current.pending.length) {
      const wait = sequenceHold - (at - current.advanced);
      if (wait > 0) { timer.current = setTimeout(advance, wait); return; }
      const [label, ...pending] = current.pending;
      set({ ...current, label: label!, pending, advanced: at });
      advance();
      return;
    }
    if (current.source) return;
    const wait = Math.max(thinkingHold - (at - current.appeared), sequenceHold - (at - current.advanced));
    if (wait > 0) { timer.current = setTimeout(advance, wait); return; }
    set({ live: false, label: settled.current });
  };
  const schedule = () => { if (!timer.current) advance(); };
  const route = (next: string, refine = false) => {
    if (!next) return;
    const current = phase.current;
    if (!current.live) { if (current.label !== next) set({ live: false, label: next }); return; }
    if (next === current.label || next === current.pending.at(-1)) return;
    if (current.label === idle && !current.pending.length) { set({ ...current, label: next, advanced: Date.now() }); return; }
    set({ ...current, pending: [...refine ? current.pending.slice(0, -1) : current.pending, next] });
    schedule();
  };
  const target = live ? liveTarget : settledTarget;
  useLayoutEffect(() => {
    const added = labels.slice(seen.current);
    seen.current = labels.length;
    for (const label of added) route(label);
    route(target, !added.length);
  }, [labels.length, target]);
  useLayoutEffect(() => {
    const current = phase.current;
    if (!current.live) {
      if (!live) return;
      const at = Date.now();
      set({ live: true, label: current.label || liveTarget, pending: [], appeared: at, advanced: at, source: true });
      return;
    }
    set({ ...current, source: live, pending: live ? current.pending : [] });
    schedule();
  }, [live]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return phase.current.label || target;
}

const working = (label: string) => label === t("Plowing…");

function ThinkingHeader({ label, reviewing }: { label: string; reviewing?: boolean }) {
  return <>
    <Cells size={12} animated />
    {working(label) ? <OxWorkingText aria-hidden="true" data-testid="conversation.thinkingLine" />
      : <ShimmerText text={label} lineLimit={1} data-testid={reviewing ? "conversation.backgroundExecutions.reviewing" : "conversation.thinkingLine"} />}
  </>;
}

function ActivityBubble() {
  return <div className="activity-bubble" role="status" aria-label={oxWorkingAccessibilityLabel()} data-testid="conversation.activity">
    <Cells size={12} animated /><OxWorkingText aria-hidden="true" />
  </div>;
}

function StepGroup({ group, conversation, sources, onFile, onError }: { group: Group; conversation?: Conversation; sources: Sources; onFile: OpenFile; onError: (error: unknown) => void }) {
  const card = useRef<HTMLDetailsElement>(null);
  const [shown, setShown] = useState<string>();
  const last = group.entries.at(-1);
  const labels = group.entries.map(preview);
  const reviewing = !!conversation?.reviewing;
  const idle = reviewing ? t("Reviewing background result…") : t("Plowing…");
  const liveTarget = labels.findLast(Boolean) ?? idle;
  const started = group.messages[0]?.time;
  const key = conversation && started ? conversation.id + ":" + started : undefined;
  const wasLive = useRef(group.live);
  if (wasLive.current && !group.live && key) completions.set(key, Date.now());
  wasLive.current = group.live;
  const end = key ? completions.get(key) : undefined;
  const settledTarget = last?.kind === "call" ? last.label : !last && group.requests.length ? group.requests.at(-1)!.request.title : end === undefined ? t("Thought process") : thoughtFor(end - group.start);
  const label = useStepLabel(group.live, idle, liveTarget, settledTarget, labels);
  const header = group.live ? <ThinkingHeader label={label} reviewing={reviewing && label === idle} /> : <><span className="step-label ellipsis">{label}</span><ChevronRight size={14} className="step-chevron" /></>;
  const files = !group.live && !!group.files.length && <div className="card-actions step-artifacts">{group.files.map(file => <AttachmentChip key={file.id} file={file} onOpen={onFile} />)}</div>;
  const empty = !group.entries.length && !group.requests.length;
  const answered = (at: number) => group.requests.filter(item => item.at === at).map(({ request }) => <RequestRow key={request.id} request={request} />);
  const row = { conversation: conversation?.id ?? "", sources, shown, onToggle: (id: string) => setShown(current => current === id ? undefined : id), onError };
  const reveal = (id: string) => {
    const element = card.current;
    if (!element) return;
    element.open = true;
    setShown(id);
    setTimeout(() => element.querySelector(`[data-step="${id}"]`)?.scrollIntoView({ block: "center", behavior: prefersStill() ? "auto" : "smooth" }), 260);
  };
  const used = uniqueSources(group.messages.flatMap(message => message.steps ?? []));
  return <>
    <details ref={card} className="step-card step-group" data-live={group.live || undefined} data-empty={empty || undefined} data-testid="conversation.steps">
      <summary role={empty ? "status" : undefined} aria-label={group.live && working(label) ? oxWorkingAccessibilityLabel() : undefined} onClick={empty ? event => event.preventDefault() : undefined}>{header}</summary>
      <div className="step-list">
        {group.messages.map((message, index) => {
          if (message.role === "tool") return <Fragment key={message.id + ":" + index}>{answered(index)}<MessageSteps message={message} {...row} /></Fragment>;
          const running = group.live && index === group.messages.length - 1;
          return <Fragment key={message.id + ":" + index}>
            {answered(index)}
            {message.thinking && <p className="step-thinking">{message.thinking.split(/\*\*([^*\n]+)\*\*/g).map((part, at) => at % 2 ? <b key={at}>{part}</b> : part)}</p>}
            {message.action && (message.steps || group.messages[index + 1]?.role !== "tool") && <MessageSteps message={message} running={running} {...row} />}
          </Fragment>;
        })}
        {answered(group.messages.length)}
      </div>
    </details>
    <SourceChipList items={used} sources={sources} testID="conversation" onResults={reveal} />
    {files}
  </>;
}

function UserContent({ text, skill, attachments, onFile, onSkill }: { text: string; skill?: SkillInvocation; attachments?: Attachment[]; onFile: OpenFile; onSkill: (name: string) => void }) {
  const shown = skill?.source === "system" ? text || "Ox" : text;
  return <>
    {skill && skill.source !== "system" && <button type="button" className="msg-skill" aria-label={`/${skill.name}, ${skill.description}`} data-testid={"conversation.message.skill." + skill.name} onClick={() => onSkill(skill.name)}>/{skill.name}</button>}
    <Attachments files={attachments} onFile={onFile} />
    {shown && <p className="msg-user">{shown}</p>}
  </>;
}

function QueuedTurn({ message, id, onFile, onSkill, onEdit, onError }: {
  message: QueuedMessage; id: string; onFile: OpenFile; onSkill: (name: string) => void; onEdit: () => void; onError: (error: unknown) => void;
}) {
  return <article className="turn-user turn-queued" aria-label={t("You, queued")} data-testid="conversation.message.user">
    <UserContent text={message.text} skill={message.skill} attachments={message.attachments} onFile={onFile} onSkill={onSkill} />
    <div className="card-actions turn-actions"><span className="queued-label">{t("Queued")}</span>
      {message.editable && <TextButton aria-label={t("Edit queued messages")} data-testid="conversation.message.editQueued" onClick={onEdit}>{t("Edit")}</TextButton>}
      <TextButton aria-label={t("Cancel queued message")} data-testid="conversation.message.cancelQueued" onClick={() => void call("cancelQueued", { id, queued: message.id }).catch(onError)}>{t("Cancel")}</TextButton></div>
  </article>;
}

function FollowIntentList({ intents, onSelect }: { intents: FollowIntent[]; onSelect: (intent: FollowIntent) => void }) {
  return <div className="follow-intents" role="group" aria-label={t("Suggested next steps")}>
    {intents.map(intent => <button type="button" key={intent.label} className="follow-intent" data-testid="conversation.followIntent" title={intent.message} onClick={() => onSelect(intent)}>
      <CornerDownRight size={15} aria-hidden="true" /><span>{intent.label}</span></button>)}
  </div>;
}

function CopyMessageButton({ text, onError }: { text: string; onError: (error: unknown) => void }) {
  const [copied, copy] = useCopyFeedback(onError);
  return <IconButton label={copied ? t("Copied") : t("Copy message")} data-testid="conversation.message.copy" onClick={() => copy(text)}>{copied ? <Check size={15} /> : <Clipboard size={15} />}</IconButton>;
}

function UserTurn({ message, conversation, onFile, onSkill, onError, onEdit, onFork }: {
  message: Message; onSkill: (name: string) => void; conversation?: Conversation; onFile: OpenFile; onError: (error: unknown) => void; onFork: (entry?: number) => void; onEdit: (message: Message) => void;
}) {
  const settled = !conversation?.running && message.parentEntry !== undefined;
  return <article className="turn-user" aria-label={t("You")} data-testid="conversation.message.user">
    <UserContent text={message.text} skill={message.skill} attachments={message.attachments} onFile={onFile} onSkill={onSkill} />
    {message.text && <div className="card-actions turn-actions">
      <CopyMessageButton text={message.text} onError={onError} />
      {settled && <IconButton label={t("Branch from here")} data-testid="conversation.message.branch" onClick={() => onFork(message.parentEntry)}><GitBranch size={15} /></IconButton>}
      {settled && !message.skill && <IconButton label={t("Edit message")} data-testid="conversation.message.edit" onClick={() => onEdit(message)}><Pencil size={15} /></IconButton>}
    </div>}
  </article>;
}

function TurnEndingCard({ ending, onResume, onRetry, onLogin }: { ending: TurnEnding; onResume?: () => void; onRetry?: () => void; onLogin?: () => void }) {
  const failed = ending.kind === "failed";
  const action = !failed ? onResume && { label: t("Resume"), id: "resume", perform: onResume }
    : onLogin ? { label: t("Log in"), id: "login", perform: onLogin } : onRetry && { label: t("Try Again"), id: "retry", perform: onRetry };
  const id = "conversation." + ending.kind;
  return <section className="turn-ending" data-kind={ending.kind} role={failed ? "alert" : undefined}>
    {failed ? <CircleAlert size={16} aria-hidden="true" /> : <span className="stop-mark" aria-hidden="true" />}
    <div className="grow"><b data-testid={id}>{failed ? t("Failed") : t("Stopped")}</b>
      <p data-testid={id + ".message"}>{failed ? ending.message : t("This reply was stopped before it finished.")}</p></div>
    {action && <Button small data-testid={id + "." + action.id} onClick={action.perform}>{action.label}</Button>}
  </section>;
}

function CompactionDivider() {
  return <div className="transcript-divider" role="note" data-testid="conversation.message.contextCompaction"><span><Shrink size={13} aria-hidden="true" />{t("Context compacted")}</span></div>;
}

function Attachments({ files, onFile }: { files?: Attachment[]; onFile: OpenFile }) {
  return !!files?.length && <div className="card-actions">{files.map(file => <AttachmentChip key={file.id} file={file} onOpen={onFile} />)}</div>;
}

function AgentText({ message, tail, onFile, onError, onRevealing }: {
  message: Message; tail: boolean; onFile: OpenFile; onError: (error: unknown) => void; onRevealing: (value: boolean) => void;
}) {
  const [shown, revealing] = useReveal(message.text, message.id === "stream", tail);
  const shoveler = shovelerOf(message);
  useLayoutEffect(() => {
    if (!tail) return;
    onRevealing(revealing);
    return () => onRevealing(false);
  }, [tail, revealing, onRevealing]);
  return <div className="turn-text" data-streaming={message.id === "stream" || undefined} data-testid="conversation.message.agent">
    <Attachments files={message.attachments} onFile={onFile} />
    {shown && <Markdown text={shown} onFile={onFile} onError={onError} />}
    {shoveler && <ShovelerView shoveler={shoveler} accessibilityPrefix={"conversation.message.shoveler." + message.id} onOpenFile={file => onFile(file.path, { id: file.path, name: file.name, mime: file.mime ?? "application/octet-stream", size: file.size })} />}
  </div>;
}

function useStalled(streaming: boolean, text: string) {
  const [stalled, setStalled] = useState<string>();
  useEffect(() => {
    if (!streaming) return;
    const timer = setTimeout(() => setStalled(text), 700);
    return () => { clearTimeout(timer); setStalled(undefined); };
  }, [streaming, text]);
  return streaming && stalled === text;
}

function AgentTurn({ blocks, last, streaming, conversation, sources, requestCard, onFile, onError, onFork, onRevealing }: {
  blocks: Block[]; last: boolean; streaming: boolean; conversation?: Conversation; sources: Sources; requestCard: (request: Request) => ReactNode; onFile: OpenFile;
  onError: (error: unknown) => void; onFork: (entry?: number) => void; onRevealing?: (value: boolean) => void;
}) {
  const [revealing, setRevealing] = useState(false);
  const report = useCallback((value: boolean) => { setRevealing(value); onRevealing?.(value); }, [onRevealing]);
  const texts = blocks.flatMap(block => block.kind === "text" ? [block.message] : []);
  const final = texts.at(-1);
  const text = texts.map(message => message.text).join("\n\n");
  const stalled = useStalled(last && streaming, text) && !revealing;
  const active = last && (!!conversation?.running || revealing);
  return <article className="msg-chief" aria-label="Ox">
    <div className="turn-body">
      {blocks.map(block => {
        if (block.kind === "compaction") return <CompactionDivider key={block.key} />;
        if (block.kind === "requests") return <Fragment key={block.key}>{block.requests.map(requestCard)}</Fragment>;
        if (block.kind === "group") return <StepGroup key={block.key} group={block} conversation={conversation} sources={sources} onFile={onFile} onError={onError} />;
        const tail = last && block.message === final;
        return <AgentText key={block.key} message={block.message} tail={tail} onFile={onFile} onError={onError} onRevealing={report} />;
      })}
      <div className="card-actions turn-actions" data-active={active || undefined}>
        {stalled && <ActivityBubble />}
        {!active && <>
          {text && <CopyMessageButton text={text} onError={onError} />}
          {!conversation?.running && final?.parentEntry !== undefined && <IconButton label={t("Branch from here")} data-testid="conversation.message.branch" onClick={() => onFork(final.parentEntry)}><GitBranch size={15} /></IconButton>}
        </>}
      </div>
    </div>
  </article>;
}

const calls = (message: Message): Entry[] => (message.steps?.map(step => step.purpose) ?? [message.action || t("Tool result")]).map(label => ({ kind: "call", label }));

function segment(messages: Message[], placed: Map<number, Request[]>, folded: Map<number, Request[]>, live: boolean, reviewing: boolean) {
  const segments: Segment[] = [];
  let agent: Extract<Segment, { kind: "agent" }> | undefined;
  let groups = 0;
  const open = (index: number) => {
    if (!agent) { agent = { kind: "agent", key: "agent-" + index, blocks: [] }; groups = 0; segments.push(agent); }
    return agent;
  };
  const group = (turn: Extract<Segment, { kind: "agent" }>, index: number) => {
    const last = turn.blocks.at(-1);
    if (last?.kind === "group") return last;
    const created: Group = { kind: "group", key: "group-" + groups++, messages: [], entries: [], requests: [], start: messages[index - 1]?.time ?? messages[index]?.time ?? 0, live: false, files: [] };
    turn.blocks.push(created);
    return created;
  };
  const fold = (index: number) => {
    const answered = folded.get(index);
    if (!answered) return;
    const steps = group(open(index), index);
    steps.requests.push(...answered.map(request => ({ at: steps.messages.length, request })));
  };
  const latest = messages.findLastIndex(message => !message.progress);
  messages.forEach((message, index) => {
    const compact = () => { if (message.compacted) (agent ? agent.blocks : segments).push({ kind: "compaction", key: "compaction-" + index }); };
    const before = placed.get(index);
    fold(index);
    if (message.role === "user") {
      if (before) (agent ? agent.blocks : segments).push({ kind: "requests", key: "requests-" + index, requests: before });
      agent = undefined;
      segments.push({ kind: "user", message });
      compact();
      return;
    }
    if (message.background) agent = undefined;
    const turn = open(index);
    if (before) turn.blocks.push({ kind: "requests", key: "requests-" + index, requests: before });
    if (isStep(message)) {
      const steps = group(turn, index);
      steps.messages.push(message);
      if (message.role === "tool") {
        steps.entries.push(...calls(message));
        steps.files.push(...message.attachments ?? []);
      } else {
        if (message.thinking) steps.entries.push({ kind: "reasoning", text: message.thinking, open: message.id === "stream" && !message.text.trim() && !message.action });
        if (message.action && (message.steps || message.id !== "stream" && index === latest)) steps.entries.push(...calls(message));
      }
      compact();
      return;
    }
    if (message.thinking) {
      const steps = group(turn, index);
      steps.messages.push({ ...message, text: "", action: undefined });
      steps.entries.push({ kind: "reasoning", text: message.thinking, open: message.id === "stream" && !message.text.trim() && !message.action });
    }
    turn.blocks.push({ kind: "text", key: "text-" + turn.blocks.filter(block => block.kind === "text").length, message });
    if (message.action && (message.steps || index === latest)) {
      const steps = group(turn, index + 1);
      steps.messages.push({ ...message, text: "", thinking: undefined });
      if (message.id !== "stream" || message.steps) steps.entries.push(...calls(message));
    }
    compact();
  });
  fold(messages.length);
  const trailing = placed.get(messages.length);
  if (live) {
    if (reviewing) agent = undefined;
    const turn = open(messages.length);
    if (trailing) turn.blocks.push({ kind: "requests", key: "requests-" + messages.length, requests: trailing });
    const activity = turn.blocks.findLast(block => block.kind === "text" || block.kind === "group");
    (activity?.kind === "group" ? activity : group(turn, messages.length)).live = true;
  } else if (trailing) (agent ? agent.blocks : segments).push({ kind: "requests", key: "requests-" + messages.length, requests: trailing });
  return segments;
}

export function Transcript({ conversation, sources, requests, outgoing, onFile, onError, onFork, onEdit, onEditQueued, onSkill, onFollow, onRetry, onResume, onLogin, respond, children, onDrop, onRevealing, notify }: {
  conversation?: Conversation; sources: Sources; requests: Request[]; outgoing?: Pick<Message, "text" | "skill">; onFile: OpenFile; onError: (error: unknown) => void; onFork: (entry?: number) => void;
  onEdit: (message: Message) => void; onEditQueued: () => void; onSkill: (name: string) => void; onFollow: (intent: FollowIntent) => void; onRetry?: () => void; onResume?: () => void; onLogin?: () => void; respond: (id: string, answer: string) => Promise<unknown>;
  children: ReactNode; onDrop: (items: FileList) => void; onRevealing?: (value: boolean) => void; notify: (text: string) => void;
}) {
  const [openFileMenu, fileMenu] = useFileMenu({ readOnly: !conversation || conversation.temporary || conversation.running, onError, notify });
  const resolver = useMemo(() => ({ conversation: conversation?.id, revision: (conversation?.messages.length ?? 0) * 2 + Number(!!conversation?.running) }),
    [conversation?.id, conversation?.messages.length, conversation?.running]);
  const view = useRef<HTMLDivElement>(null);
  const sticky = useRef(true);
  const shownForm = useRef<string>(undefined);
  const [bottom, setBottom] = useState(true);
  const away = useRef<ReturnType<typeof setTimeout>>(undefined);
  const following = useRef(0);
  const mounted = useRef(0);
  const follow = (element: HTMLElement) => {
    const gap = element.scrollHeight - element.clientHeight - element.scrollTop;
    if (gap < 1) return;
    following.current = performance.now() + 500;
    const settled = performance.now() - mounted.current > 600 && gap < element.clientHeight * 0.6;
    if (settled && gap > 28 && !prefersStill()) element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
    else element.scrollTop = element.scrollHeight;
  };
  const leaving = useRef(0);
  const reading = useRef(0);
  const transcriptWindow = useRef<TranscriptWindow.TranscriptWindow>({});
  const earlierReveal = useRef<{ height: number; top: number }>(undefined);
  const [, rewindow] = useState(0);
  const blockRange = useRef<TranscriptWindow.BlockRange>({ lowerBound: 0, upperBound: 0 });
  const revealEarlier = (element: HTMLElement) => {
    if (earlierReveal.current || !TranscriptWindow.hasEarlier(transcriptWindow.current, blockRange.current) || element.scrollTop >= element.clientHeight * 2) return;
    earlierReveal.current = { height: element.scrollHeight, top: element.scrollTop };
    element.style.overflowAnchor = "none";
    transcriptWindow.current = TranscriptWindow.revealEarlier(transcriptWindow.current, blockRange.current);
    rewindow(count => count + 1);
  };
  const leave = (element: HTMLElement) => {
    if (performance.now() < following.current) element.scrollTo({ top: element.scrollTop, behavior: "instant" });
    following.current = 0;
    sticky.current = false;
    leaving.current = performance.now() + 400;
    reading.current = performance.now() + 1000;
    revealEarlier(element);
  };
  useEffect(() => () => clearTimeout(away.current), []);
  const id = conversation?.id;
  const shown = useRef({ id, generation: 0 });
  const switched = shown.current.id !== id;
  if (switched) shown.current = { id, generation: shown.current.generation + (shown.current.id !== undefined && id !== undefined ? 1 : 0) };
  useEffect(() => { sticky.current = true; shownForm.current = undefined; clearTimeout(away.current); setBottom(true); }, [id]);
  const lastUser = conversation?.messages.findLast(message => message.role === "user")?.id ?? conversation?.queued?.at(-1)?.id;
  const seenUser = useRef(lastUser);
  if (seenUser.current !== lastUser) {
    if (seenUser.current !== undefined && lastUser !== undefined) sticky.current = true;
    seenUser.current = lastUser;
  }
  const lastRequest = requests.findLast(request => !request.status)?.id;
  const seenRequest = useRef(lastRequest);
  if (seenRequest.current !== lastRequest) {
    if (lastRequest !== undefined) sticky.current = true;
    seenRequest.current = lastRequest;
  }
  useEffect(() => {
    const form = requests.findLast(request => !request.status && request.form);
    if (form) {
      if (shownForm.current !== form.id) {
        shownForm.current = form.id;
        const card = view.current?.querySelector<HTMLElement>(`[data-input-form="${CSS.escape(form.id)}"]`);
        card?.scrollIntoView({ block: "start" });
        card?.querySelector("input")?.focus({ preventScroll: true });
      }
      return;
    }
    shownForm.current = undefined;
    if (sticky.current && view.current) follow(view.current);
  }, [conversation?.messages, requests, id]);
  const stored = conversation?.messages ?? [];
  const pending = outgoing && stored.findLast(message => message.role === "user")?.text !== outgoing.text && !conversation?.queued?.some(queued => queued.text === outgoing.text);
  const messages = pending ? [...stored, { id: "outgoing", role: "user" as const, ...outgoing, time: Date.now() }] : stored;
  const waiting = requests.some(request => !request.status);
  const thread = messages.length || requests.length || conversation?.running;
  const unanswered = useRef(new Set<string>());
  if (switched) unanswered.current.clear();
  const [, refold] = useState(0);
  const folding = requests.filter(request => request.status && unanswered.current.has(request.id)).map(request => request.id).join();
  useEffect(() => {
    if (!folding) return;
    const timer = setTimeout(() => {
      for (const request of folding.split(",")) unanswered.current.delete(request);
      refold(count => count + 1);
    }, 320);
    return () => clearTimeout(timer);
  }, [folding]);
  const placed = new Map<number, Request[]>();
  const folded = new Map<number, Request[]>();
  for (const request of requests) {
    let at = request.time === undefined ? -1 : messages.findIndex(message => message.time > request.time!);
    if (at < 0) at = messages.length;
    if (!request.status) unanswered.current.add(request.id);
    else if (!unanswered.current.has(request.id) && !request.page) { folded.set(at, [...folded.get(at) ?? [], request]); continue; }
    while (at > 0 && at < messages.length && isStep(messages[at]!) && (isStep(messages[at - 1]!) || messages[at - 1]!.action)) at++;
    placed.set(at, [...placed.get(at) ?? [], request]);
  }
  const last = messages.at(-1);
  const nextSteps = conversation?.follow;
  const reviewing = !!conversation?.reviewing && !messages.some(message => message.background === conversation.reviewing);
  const streaming = !!conversation?.running && !waiting && !reviewing && last?.role === "assistant" && !isStep(last) && !last.action && !last.progress;
  const segments = segment(messages, placed, folded, !!conversation?.running && !waiting && !streaming, reviewing);
  blockRange.current = { lowerBound: 0, upperBound: segments.length };
  transcriptWindow.current = switched || transcriptWindow.current.start === undefined ? TranscriptWindow.open(blockRange.current) : TranscriptWindow.reconcile(transcriptWindow.current, blockRange.current);
  const first = TranscriptWindow.range(transcriptWindow.current, blockRange.current).lowerBound;
  const earlier = TranscriptWindow.hasEarlier(transcriptWindow.current, blockRange.current);
  useLayoutEffect(() => {
    const reveal = earlierReveal.current;
    const element = view.current;
    if (!reveal || !element) return;
    earlierReveal.current = undefined;
    reading.current = 0;
    element.scrollTop = reveal.top + element.scrollHeight - reveal.height;
    requestAnimationFrame(() => { element.style.overflowAnchor = ""; });
  }, [first]);
  const requestCard = (request: Request) => <RequestCard key={request.id} request={request} folding={!!request.status && !request.page} onError={onError} respond={respond} />;
  useEffect(() => {
    const element = view.current;
    if (!element) return;
    mounted.current = performance.now();
    let floor = 0;
    let width = 0;
    const observer = new ResizeObserver(() => {
      const inner = element.firstElementChild;
      if (inner instanceof HTMLElement && inner.classList.contains("transcript")) {
        if (inner.clientWidth !== width) { width = inner.clientWidth; floor = 0; inner.style.minHeight = ""; }
        const { bottom = 0 } = inner.lastElementChild?.getBoundingClientRect() ?? {};
        const used = bottom - inner.getBoundingClientRect().top;
        floor = Math.min(Math.max(floor, inner.offsetHeight), Math.ceil(used + element.clientHeight * 0.3));
        inner.style.minHeight = floor + "px";
      }
      if (sticky.current && !shownForm.current) follow(element);
    });
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    const inner = element.querySelector(".transcript");
    const observe = () => { for (const child of inner?.children ?? []) observer.observe(child); };
    const added = new MutationObserver(observe);
    if (inner) added.observe(inner, { childList: true });
    observe();
    return () => { observer.disconnect(); added.disconnect(); };
  }, [id, !!thread]);
  return <>
    <FileMenuContext value={openFileMenu}><ConversationFileResolver value={resolver}><div className="feed" ref={view} onWheel={event => { if (event.deltaY < 0) leave(event.currentTarget); }}
      onKeyDown={event => { if (["ArrowUp", "PageUp", "Home"].includes(event.key)) leave(event.currentTarget); }}
      onPointerDown={event => { if (event.target === event.currentTarget) { following.current = 0; reading.current = performance.now() + 1000; } }} onClickCapture={event => { if ((event.target as Element).closest("summary")) sticky.current = false; }} onScroll={event => {
      const element = event.currentTarget;
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      if (performance.now() < following.current && distance > 1) return;
      if (performance.now() < reading.current) { reading.current = performance.now() + 300; revealEarlier(element); }
      sticky.current = distance < (performance.now() < leaving.current ? 1 : 70);
      clearTimeout(away.current);
      if (distance < 6) setBottom(true);
      else away.current = setTimeout(() => setBottom(false), 140);
    }} onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); onDrop(event.dataTransfer.files); } }}>
      {thread ? <div key={shown.current.generation} className="feed-inner transcript" aria-label={t("Conversation transcript")}>
        {earlier && <div className="earlier-boundary" role="status" aria-label={t("Loading earlier messages…")}><Cells size={16} animated /></div>}
        {segments.map((part, index) => {
          if (index < first) return null;
          if (part.kind === "compaction") return <CompactionDivider key={part.key} />;
          if (part.kind === "requests") return <Fragment key={part.key}>{part.requests.map(requestCard)}</Fragment>;
          if (part.kind === "user") return <UserTurn key={part.message.id} message={part.message} conversation={conversation} onFile={onFile} onSkill={onSkill} onError={onError} onFork={onFork} onEdit={onEdit} />;
          const tail = index === segments.length - 1;
          return <AgentTurn key={part.key} blocks={part.blocks} last={tail} streaming={streaming} conversation={conversation} sources={sources} requestCard={requestCard}
            onFile={onFile} onError={onError} onFork={onFork} onRevealing={tail ? onRevealing : undefined} />;
        })}
        {conversation?.queued?.map(queued => <QueuedTurn key={queued.id} message={queued} id={conversation.id} onFile={onFile} onSkill={onSkill} onEdit={onEditQueued} onError={onError} />)}
        {conversation?.ending && !conversation.running && !pending && <TurnEndingCard ending={conversation.ending} onRetry={onRetry} onResume={onResume} onLogin={onLogin} />}
        {conversation && nextSteps && !conversation.running && !conversation.ending && !pending && <FollowIntentList intents={nextSteps} onSelect={onFollow} />}
      </div> : <div className="feed-inner">{children}</div>}
      {!bottom && <div className="jump-anchor"><Button small className="jump-latest" data-testid="conversation.scrollToBottom"
        onClick={() => view.current?.scrollTo({ top: view.current.scrollHeight, behavior: "smooth" })}>{t("Jump to latest")}<ArrowDown size={14} /></Button></div>}
    </div></ConversationFileResolver></FileMenuContext>
    {fileMenu}
  </>;
}
