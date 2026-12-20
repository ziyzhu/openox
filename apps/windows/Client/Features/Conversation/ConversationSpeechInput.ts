import { useCallback, useEffect, useRef, useState } from "react";
import type { AppEvent } from "../../../Windows/Shared/contracts";
import { call, errorText } from "../../OxClient";
import { dictationSeparator } from "./ConversationComposerModel";
import { t } from "../../../Windows/Renderer/L10n";

type Hold = "send" | "cancel";
export type SpeechTrigger = { type: "hold"; action: Hold } | { type: "tap" };
export type SpeechState = { type: "idle" } | { type: "finalizing" } | { type: "starting"; trigger: SpeechTrigger } | { type: "recording"; trigger: SpeechTrigger };
type Destination = "send" | "draft";
type Session = { id: string; pressedAt: number; destination: Destination; draft: string; timer?: ReturnType<typeof setTimeout> };

const tapDuration = 350;
const captureTail = 250;
const kept = () => t("Nothing was sent. Your words are in the draft.");
const silent = () => t("No speech detected. Nothing was sent.");

export function speechStatus(state: SpeechState, destination: Destination) {
  if (state.type === "idle") return "";
  if (state.type === "starting") return t("Preparing speech…");
  if (state.type === "finalizing") return destination === "send" ? t("Transcribing and sending…") : t("Transcribing…");
  if (state.trigger.type === "tap") return destination === "send" ? t("Tap to send") : t("Tap to add to draft");
  if (state.trigger.action === "cancel") return t("Release to cancel");
  return destination === "send" ? t("Release to send") : t("Release to add to draft");
}

export function useSpeechInput({ draft, locale, empty, onDraft, onSend, onNotice, onError }: {
  draft: string; locale: string; empty: boolean; onDraft: (text: string) => void; onSend: () => void; onNotice: (text: string) => void; onError: (error: unknown) => void;
}) {
  const [state, show] = useState<SpeechState>({ type: "idle" });
  const [transcript, setTranscript] = useState("");
  const [submitting, setSubmitting] = useState<string>();
  const current = useRef<SpeechState>(state);
  const spoken = useRef("");
  const session = useRef<Session | undefined>(undefined);
  const level = useRef(0);
  const actions = useRef({ draft, onDraft, onSend, onNotice, onError });
  actions.current = { draft, onDraft, onSend, onNotice, onError };

  const setState = useCallback((next: SpeechState) => { current.current = next; show(next); }, []);
  const close = useCallback(() => {
    const active = session.current;
    if (!active) return;
    clearTimeout(active.timer);
    session.current = undefined;
    level.current = 0;
    spoken.current = "";
    setTranscript("");
    setState({ type: "idle" });
  }, [setState]);
  const cancel = useCallback(() => {
    const active = session.current;
    if (!active) return;
    close();
    void call("speechCancel", { id: active.id });
  }, [close]);
  const keep = useCallback((text: string) => actions.current.onDraft(actions.current.draft + dictationSeparator(actions.current.draft, text) + text), []);
  const stop = useCallback((lost: () => void) => {
    const text = spoken.current.trim();
    cancel();
    if (!text) { lost(); return; }
    keep(text);
    actions.current.onNotice(kept());
  }, [cancel, keep]);
  const limit = useCallback((seconds: number, message: string) => {
    const active = session.current!;
    clearTimeout(active.timer);
    active.timer = setTimeout(() => stop(() => actions.current.onNotice(message)), seconds * 1000);
  }, [stop]);

  useEffect(() => window.ox.subscribe((event: AppEvent) => {
    if (event.type !== "speech" || event.id !== session.current?.id) return;
    if (event.level !== undefined) level.current = event.level;
    if (event.transcript !== undefined) { spoken.current = event.transcript; setTranscript(event.transcript); }
    if (event.failure !== undefined) stop(() => actions.current.onError(new Error(event.failure)));
  }), [stop]);
  useEffect(() => cancel, [cancel]);
  useEffect(() => {
    if (submitting === undefined || submitting !== draft) return;
    setSubmitting(undefined);
    actions.current.onSend();
  }, [submitting, draft]);

  const finish = () => {
    const active = session.current;
    if (!active || current.current.type !== "recording") return;
    setState({ type: "finalizing" });
    level.current = 0;
    limit(15, t("Transcription took too long. Nothing was sent. Please try again."));
    setTimeout(() => {
      if (session.current !== active) return;
      void call("speechFinish", { id: active.id }).then(text => {
        if (session.current !== active) return;
        close();
        if (!text) { actions.current.onNotice(silent()); return; }
        const unchanged = actions.current.draft === active.draft;
        keep(text);
        if (active.destination === "draft") return;
        if (unchanged) setSubmitting(active.draft + dictationSeparator(active.draft, text) + text);
        else actions.current.onNotice(kept());
      }, error => { if (session.current === active) stop(() => actions.current.onError(error)); });
    }, captureTail);
  };

  const begin = (trigger: SpeechTrigger) => {
    if (session.current) return;
    const active: Session = { id: crypto.randomUUID(), pressedAt: performance.now(), destination: empty ? "send" : "draft", draft };
    session.current = active;
    setState({ type: "starting", trigger });
    limit(180, t("Speech setup took too long. Please try again."));
    void call("speechStart", { id: active.id, locale }).then(() => {
      if (session.current !== active || current.current.type !== "starting") return;
      setState({ type: "recording", trigger: current.current.trigger });
      limit(300, t("Recording reached the five-minute limit. Nothing was sent."));
    }, error => { if (session.current === active) { close(); actions.current.onError(new Error(errorText(error))); } });
  };

  const choose = (action: Hold) => {
    const now = current.current;
    if (now.type === "recording" && now.trigger.type === "hold" && now.trigger.action !== action) setState({ type: "recording", trigger: { type: "hold", action } });
  };

  const lift = () => {
    const now = current.current, active = session.current;
    if (!active || (now.type !== "starting" && now.type !== "recording") || now.trigger.type !== "hold") return;
    if (now.trigger.action === "cancel") cancel();
    else if (performance.now() - active.pressedAt < tapDuration) setState({ type: now.type, trigger: { type: "tap" } });
    else if (now.type === "recording") finish();
    else { cancel(); actions.current.onNotice(silent()); }
  };

  const interrupt = () => stop(() => actions.current.onNotice(t("Recording interrupted. Nothing was sent.")));
  return { state, transcript, level, destination: session.current?.destination ?? "send", begin, choose, lift, finish, cancel, interrupt };
}
export type SpeechInput = ReturnType<typeof useSpeechInput>;
