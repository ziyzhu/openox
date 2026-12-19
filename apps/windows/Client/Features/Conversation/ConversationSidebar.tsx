import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { Ellipsis, Pin } from "lucide-react";
import type { Conversation, Request, Snapshot } from "../../../Windows/Shared/contracts";
import { Icon } from "../../../Windows/Renderer/Icon";
import { call } from "../../OxClient";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Button, IconButton, Modal, prefersStill } from "../../UI/Surfaces";
import { appLocale, t } from "../../../Windows/Renderer/L10n";

export type Summary = Omit<Conversation, "messages">;
type Status = "working" | "attention" | "done" | "stall" | "idle";
type Waiting = ReadonlyMap<string, Request["kind"]>;
function awaiting(kind: Request["kind"]) {
  switch (kind) {
    case "approval": return t("Awaiting approval");
    case "choice": case "form": return t("Awaiting reply");
    case "secret": case "callback": case "login": return t("Awaiting log in");
    case "handoff": return t("Needs you");
  }
}
const none: Waiting = new Map();

const status = (item: Summary, waiting = none, current?: string): Status => waiting.has(item.id) ? "attention" : item.running ? "working" : item.ending?.kind === "failed" ? "stall" : item.unread && item.id !== current ? "done" : "idle";
const statusLabel = (value: Status, kind?: Request["kind"]) => value === "attention" ? awaiting(kind ?? "handoff") : value === "working" ? t("Running") : value === "stall" ? t("Failed") : t("Unread");
const time = (updated: number) => new Date(updated).toDateString() === new Date().toDateString()
  ? new Date(updated).toLocaleTimeString(appLocale(), { hour: "numeric", minute: "2-digit" }) : new Date(updated).toLocaleDateString();

export function ConversationSidebar({ open, state, current, sending, waiting = none, settingsOpen, menuTarget, onNew, onFind, onSelect, onSettings, onMenu }: {
  open: boolean; state: Snapshot; current?: string; sending?: boolean; waiting?: Waiting; settingsOpen: boolean; menuTarget?: string; onNew: () => void; onFind: () => void; onSelect: (id: string) => void;
  onSettings: () => void; onMenu: (event: MouseEvent<HTMLElement>, target: Summary) => void;
}) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem("ox.sidebarWidth")) || undefined);
  useEffect(() => { if (width) localStorage.setItem("ox.sidebarWidth", String(width)); document.documentElement.style.setProperty("--sidebar-w", (width ?? 232) + "px"); }, [width]);
  const resize = (value: number) => setWidth(Math.round(Math.min(420, Math.min(innerWidth - 480, Math.max(200, value)))));
  const listed = state.conversations.filter(item => item.running).length + (sending && state.conversations.some(item => item.id === current && !item.running) ? 1 : 0);
  const needs = state.conversations.some(item => waiting.has(item.id));
  const firstPlain = state.conversations.findIndex(item => !item.favorite);
  const pendingRow = sending && !state.conversations.some(item => item.id === current) && <div className="sidebar-row" role="listitem" data-row="@pending">
    <div className="nav" data-current="true" aria-current="page"><span className="grow sidebar-title"><b className="ellipsis">{t("New conversation")}</b><small className="scheduled-project">{time(Date.now())}</small></span>
      <span className="dot" data-status="working" aria-label={t("Running")} /></div>
  </div>;
  const working = listed + (sending && !state.conversations.some(item => item.id === current) ? 1 : 0);
  const list = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const element = list.current;
    if (!element || !element.offsetParent) { tops.current = new Map(); return; }
    const still = prefersStill();
    const next = new Map<string, number>();
    for (const row of element.querySelectorAll<HTMLElement>("[data-row]")) {
      const top = row.offsetTop;
      const before = tops.current.get(row.dataset.row!) ?? (tops.current.get("@pending") === top ? top : undefined);
      next.set(row.dataset.row!, top);
      if (still || before === top || before === undefined && !tops.current.size) continue;
      const rising = before === undefined || before > top;
      if (rising) row.dataset.rising = "true";
      const motion = before === undefined
        ? row.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 240, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" })
        : row.animate([{ transform: `translateY(${before - top}px)` }, { transform: "none" }], { duration: 240, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" });
      if (rising) motion.finished.then(() => delete row.dataset.rising, () => delete row.dataset.rising);
    }
    tops.current = next;
  });
  return <aside className="sidebar" aria-label={t("Conversations")} data-testid="sidebar" hidden={!open} inert={!open} style={{ ...width ? { width, flexBasis: width } : {}, "--sidebar-w": (width ?? 232) + "px" } as CSSProperties}>
    <div className="brand"><span className="logo"><Cells size={16} /></span>Ox</div>
    <Button small className="find-trigger" data-testid="sidebar.find" title={t("Find conversations (Ctrl+K)")} onClick={onFind}><Icon name="search" size={17} /> {t("Find")}</Button>
    <button type="button" className="nav" aria-label={t("New conversation")} title={t("New conversation (Ctrl+N)")} data-testid="sidebar.newConversation" aria-pressed={!current && !settingsOpen} onClick={onNew}>
      <Icon name="newChat" /><span className="grow">{t("New conversation")}</span>
    </button>
    <div className="eyebrow sidebar-heading"><Icon name="history" size={14} /><span>{t("Conversations")}</span><span className="nav-count" data-empty={!working || undefined} data-tone="working" title={t("Running")}>{working || 1}</span></div>
    <div className="sidebar-list" role="list" ref={list}>
      {state.conversations.map((item, index) => { const shown = status(item, waiting, current), label = statusLabel(shown, waiting.get(item.id)); return <Fragment key={item.id}>{index === firstPlain && pendingRow}<div className="sidebar-row" role="listitem" data-row={item.id} data-current={current === item.id || undefined} data-menu={menuTarget === item.id || undefined}
        onContextMenu={event => { event.preventDefault(); onMenu(event, item); }}>
        <button type="button" className="nav" aria-pressed={current === item.id && !settingsOpen} aria-current={current === item.id ? "page" : undefined}
          data-testid={"sidebar.row." + item.id} onClick={() => onSelect(item.id)}>
          <span className="grow sidebar-title"><b className="ellipsis">{item.title}</b>{item.updated > 0 && <small className="scheduled-project">{time(item.updated)}</small>}</span>
          {shown !== "idle" && <span className="dot" data-status={shown} role="img" aria-label={label} title={label} />}
          {item.favorite && <Pin className="sidebar-pin" size={13} aria-label={t("Pinned")} />}
        </button>
        <IconButton label={t("More actions for %@", item.title)} onClick={event => onMenu(event, item)}><Ellipsis size={16} /></IconButton>
      </div></Fragment>; })}
      {firstPlain < 0 && pendingRow}
      {!state.conversations.length && !sending && <p className="sidebar-empty">{t("No conversations yet")}</p>}
    </div>
    <div className="runbox">
      <span className="dot" data-status={needs ? "attention" : working ? "working" : "idle"} />
      <span className="grow ellipsis">{state.profile.name}</span>
      <span className="nav-count">{needs ? t("Needs you") : working ? t("Running %lld", working) : t("Ready")}</span>
    </div>
    <button type="button" className="nav" aria-label={t("Settings")} data-testid="sidebar.settings" aria-pressed={settingsOpen}
      style={{ minHeight: 36, fontSize: 13, color: "var(--ink2)" }} onClick={onSettings}>
      <Icon name="settings" />{t("Settings")}
    </button>
    <div className="resizer" role="separator" aria-label={t("Resize sidebar")} aria-orientation="vertical" aria-valuenow={width ?? 232} aria-valuemin={200} aria-valuemax={420}
      data-testid="sidebar.resizer" tabIndex={0} onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX); }}
      onDoubleClick={() => { setWidth(undefined); localStorage.removeItem("ox.sidebarWidth"); }}
      onKeyDown={event => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); resize((width ?? 232) + (event.key === "ArrowRight" ? 12 : -12)); } }} />
  </aside>;
}

export function QuickFind({ conversations, onOpen, onClose }: { conversations: Summary[]; onOpen: (id: string) => void; onClose: () => void }) {
  const results = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Summary[]>();
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setIndex(0);
    setFound(undefined);
    setFailed(false);
    if (!query.trim()) return;
    let active = true;
    const timer = setTimeout(() => void call("search", { query: query.trim().slice(0, 200) }).then(result => { if (active) setFound(result); }, () => { if (active) setFailed(true); }), 210);
    return () => { active = false; clearTimeout(timer); };
  }, [query]);
  useEffect(() => { results.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" }); }, [index]);
  const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const items = (found ?? conversations.filter(item => words.every(word => item.title.toLocaleLowerCase().includes(word)))).slice(0, 40);
  const open = (item: Summary) => { onClose(); onOpen(item.id); };
  return <Modal className="quick-find" aria-label={t("Find conversations")} data-testid="sidebar.findDialog" onDismiss={onClose} focus={input}>
    <div className="quick-find-body">
      <header>
        <Icon name="search" />
        <input ref={input} className="input" aria-label={t("Search conversations")} data-testid="sidebar.search" placeholder={t("Search conversations…")} maxLength={200}
          value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setIndex(value => (value + (event.key === "ArrowDown" ? 1 : -1) + Math.max(1, items.length)) % Math.max(1, items.length));
            } else if (event.key === "Enter" && items[index]) { event.preventDefault(); open(items[index]); }
          }} />
        <Button small aria-label={t("Close Find")} onClick={onClose}>Esc</Button>
      </header>
      <div className="find-results" ref={results} aria-label={t("Find results")}>
        {items.map((item, i) => <button type="button" key={item.id} className="find-result" aria-current={i === index} data-testid={"sidebar.result." + item.id} onClick={() => open(item)}>
          <span>{item.title.slice(0, 180)}</span><small>{item.updated > 0 ? time(item.updated) : t("Conversation")}</small>
        </button>)}
        {!items.length && <p>{query.trim() ? t("No conversations found") : t("No conversations yet")}</p>}
        {failed && <p role="status">{t("Search is unavailable. Matching titles are still shown.")}</p>}
      </div>
      <footer>{t("↑ ↓ to choose · Enter to open · Esc to close")}</footer>
    </div>
  </Modal>;
}
