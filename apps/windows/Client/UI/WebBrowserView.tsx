import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, CircleX, Ellipsis, RotateCw, WifiOff, X } from "lucide-react";
import type { BrowserBridge, BrowserMode, BrowserState } from "../../Windows/Shared/browser";
import { BrowserDownloadsBar } from "../Features/Services/BrowserDownloadsBar";
import { BrowserStartPage } from "../Features/Services/BrowserStartPage";
import { Button, IconButton } from "./Surfaces";
import { t } from "../../Windows/Renderer/L10n";

const prefixes: Record<BrowserMode, string> = { browse: "serviceBrowser", inspection: "serviceInspector", login: "serviceHandoff", handoff: "serviceHandoff" };
const hostOf = (url: string) => URL.canParse(url) ? new URL(url).host : "";

export function WebBrowserView({ bridge }: { bridge: BrowserBridge }) {
  const [state, setState] = useState<BrowserState>();
  useEffect(() => {
    const stop = bridge.subscribe(setState);
    bridge.send({ type: "ready" });
    return stop;
  }, [bridge]);
  if (!state) return null;
  const { mode, content, downloads } = state;
  const id = (control: string) => prefixes[mode] + "." + control;
  return <div className="web-browser">
    <header className="web-browser-bar">
      <IconButton label={t("Back")} data-testid={id("back")} disabled={!state.back} onClick={() => bridge.send({ type: "back" })}><ChevronLeft size={19} /></IconButton>
      <IconButton label={t("Forward")} data-testid={id("forward")} disabled={!state.forward} onClick={() => bridge.send({ type: "forward" })}><ChevronRight size={19} /></IconButton>
      <AddressBar state={state} bridge={bridge} id={id} />
      {mode === "handoff" ? <div className="web-browser-actions">
        <Button data-testid={id("cancel")} onClick={() => bridge.send({ type: "cancel" })}>{t("Cancel")}</Button>
        <Button tone="primary" data-testid={id("done")} onClick={() => bridge.send({ type: "done" })}>{t("Done")}</Button>
      </div> : <IconButton label={t("More")} aria-haspopup="menu" data-testid={id("more")} onClick={event => {
        const { left, bottom } = event.currentTarget.getBoundingClientRect();
        bridge.send({ type: "more", x: left, y: bottom + 4 });
      }}><Ellipsis size={18} /></IconButton>}
      <BrowserDownloadsBar downloads={downloads} cancel={id => bridge.send({ type: "cancelDownload", id })} />
    </header>
    {content.kind === "failed" && <div className="web-browser-empty" role="alert"><WifiOff size={30} /><h1>{t("Couldn’t Load Page")}</h1><p>{content.message}</p>
      <Button onClick={() => bridge.send({ type: "reload" })}>{t("Try Again")}</Button></div>}
    {content.kind === "start" && <BrowserStartPage websites={content.websites} open={address => bridge.send({ type: "navigate", address })} />}
  </div>;
}

function AddressBar({ state, bridge, id }: { state: BrowserState; bridge: BrowserBridge; id: (control: string) => string }) {
  const { url, loading, progress, mode, content, addressError } = state;
  const [draft, setDraft] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const editable = mode !== "handoff";
  const starting = content.kind === "start";
  useEffect(() => bridge.focusAddress(() => input.current?.focus()), [bridge]);
  useEffect(() => { if (starting) input.current?.focus(); }, [starting]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    bridge.send({ type: "navigate", address: draft ?? url });
    input.current?.blur();
  };
  const editing = draft !== undefined;
  return <form className="web-browser-address" onSubmit={submit}>
    <input ref={input} aria-label={t("Website address")} aria-invalid={!!addressError} data-testid={id("address")} readOnly={!editable} spellCheck={false} autoComplete="off" placeholder={t("Website address")}
      value={draft ?? hostOf(url)} onChange={event => setDraft(event.target.value)}
      onFocus={event => { if (!editable) return; const field = event.currentTarget; setDraft(url); requestAnimationFrame(() => field.select()); }} onBlur={() => setDraft(undefined)}
      onKeyDown={event => { if (event.key === "Escape" && editable) { event.preventDefault(); event.currentTarget.blur(); } }} />
    {editing && draft ? <IconButton label={t("Clear address")} data-testid={id("clearAddress")} onMouseDown={event => event.preventDefault()} onClick={() => setDraft("")}><CircleX size={16} /></IconButton>
      : <IconButton label={loading ? t("Stop") : t("Reload")} data-testid={id("reloadOrStop")} disabled={!url && !loading && content.kind !== "failed"}
        onClick={() => bridge.send({ type: loading ? "stop" : "reload" })}>{loading ? <X size={16} /> : <RotateCw size={15} />}</IconButton>}
    <span className="web-browser-progress" data-active={loading || undefined} style={{ transform: `scaleX(${progress})` }} />
    {addressError && !editing && <p role="alert" className="web-browser-error">{addressError}</p>}
  </form>;
}
