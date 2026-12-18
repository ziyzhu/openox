import { useEffect, useRef, useState, type RefObject } from "react";
import { ArrowUp, Check, Mic, X } from "lucide-react";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Pill } from "../../UI/Chip";
import { prefersStill } from "../../UI/Surfaces";
import { speechStatus, type SpeechInput } from "./ConversationSpeechInput";
import { t } from "../../../Windows/Renderer/L10n";

const cancelling = ({ state }: SpeechInput) => state.type === "recording" && state.trigger.type === "hold" && state.trigger.action === "cancel";

export function HoldToTalkButton({ speech, composer, disabled, onBegin }: { speech: SpeechInput; composer: RefObject<HTMLElement | null>; disabled: boolean; onBegin: () => void }) {
  const [origin, setOrigin] = useState<{ x: number; y: number }>();
  const latest = useRef(speech);
  latest.current = speech;
  const { state } = speech;
  const active = state.type !== "idle";
  const handsFree = state.type === "recording" && state.trigger.type === "tap";
  const begin = (hold: boolean) => { onBegin(); speech.begin(hold ? { type: "hold", action: "send" } : { type: "tap" }); };
  useEffect(() => {
    if (!origin) return;
    const held = new AbortController(), { signal } = held;
    const release = (action: () => void) => () => { setOrigin(undefined); action(); };
    window.addEventListener("pointermove", event => {
      const moved = Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= 32;
      const frame = composer.current!.getBoundingClientRect();
      const slack = cancelling(latest.current) ? 0 : 12;
      latest.current.choose(moved && (event.clientY < frame.top - slack || event.clientX < frame.left - slack) ? "cancel" : "send");
    }, { signal });
    addEventListener("pointerup", release(() => latest.current.lift()), { signal });
    for (const name of ["pointercancel", "blur"]) addEventListener(name, release(() => latest.current.interrupt()), { signal });
    return () => held.abort();
  }, [origin, composer]);
  return <Pill className="composer-voice" aria-label={t("Voice input")} title={active ? undefined : t("Tap to start, or hold to talk and release to send.")} data-state={cancelling(speech) ? "cancel" : state.type}
    data-testid="conversation.speechHold" disabled={disabled} aria-pressed={active}
    onMouseDown={event => event.preventDefault()} onPointerDown={event => {
      if (event.button !== 0) return;
      if (active) { speech.finish(); return; }
      setOrigin({ x: event.clientX, y: event.clientY });
      begin(true);
    }}
    onClick={event => { if (event.detail === 0) { if (active) speech.finish(); else begin(false); } }}>
    {!handsFree ? <Mic size={15} /> : speech.destination === "send" ? <ArrowUp size={15} /> : <Check size={15} />}
  </Pill>;
}

export function SpeechCancelButton({ speech }: { speech: SpeechInput }) {
  return <Pill className="composer-add" aria-label={t("Cancel voice input")} title={t("Cancel voice input")} data-testid="conversation.speechCancel" onClick={speech.cancel}><X size={17} /></Pill>;
}

export function HoldToTalkStatus({ speech }: { speech: SpeechInput }) {
  return <div className="speech-status" role="status" data-tone={cancelling(speech) ? "err" : undefined} data-testid="conversation.speechStatus">
    {speechStatus(speech.state, speech.destination)}
    {speech.state.type === "recording" && speech.state.trigger.type === "hold" && speech.state.trigger.action === "send" && <small>{t("Slide up to cancel")}</small>}
  </div>;
}

export function HoldToTalkWaveform({ speech }: { speech: SpeechInput }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const recording = speech.state.type === "recording";
  const { level } = speech;
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const context = element.getContext("2d")!;
    const still = prefersStill();
    let frame = 0, drawn = 0;
    const draw = (time: number) => {
      frame = requestAnimationFrame(draw);
      if (time - drawn < 50) return;
      drawn = time;
      const ratio = devicePixelRatio, width = element.clientWidth, height = element.clientHeight;
      if (element.width !== Math.round(width * ratio)) { element.width = Math.round(width * ratio); element.height = Math.round(height * ratio); }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = getComputedStyle(element).color;
      const columns = Math.max(Math.floor(width / 6), 2);
      for (let column = 0; column < columns; column++) {
        const envelope = 0.35 + 0.65 * Math.sin(column / (columns - 1) * Math.PI);
        const variation = still ? 0.8 : 0.5 + 0.5 * Math.abs(Math.sin(time / 250 + column * 0.55));
        const reach = Math.round(Math.sqrt(level.current) * envelope * variation * 2);
        for (let row = -2; row <= 2; row++) {
          context.globalAlpha = Math.abs(row) <= reach ? 1 : 0.18;
          context.fillRect(column * (width - 3) / (columns - 1), height / 2 + row * 4.5 - 1.5, 3, 3);
        }
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [recording, level]);
  return <div className="speech-wave" data-tone={cancelling(speech) ? "err" : undefined} aria-hidden="true">{recording ? <canvas ref={canvas} /> : <Cells size={20} animated />}</div>;
}
