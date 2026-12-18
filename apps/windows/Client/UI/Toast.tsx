import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { IconButton } from "./Surfaces";
import { t } from "../../Windows/Renderer/L10n";

export type Notice = { text: string; tone: "status" | "error"; seconds?: number };

export function Toast({ value, onClose }: { value: Notice; onClose: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const brief = value.tone === "status";
  useEffect(() => {
    setLeaving(false);
    const shown = (value.seconds ?? (brief ? 1 : 10)) * 1000;
    const fade = setTimeout(() => setLeaving(true), shown - 350);
    const timer = setTimeout(onClose, shown);
    return () => { clearTimeout(fade); clearTimeout(timer); };
  }, [value, brief, onClose]);
  return <div key={value.text} className="toast" data-tone={value.tone} data-leaving={leaving || undefined} role={brief ? "status" : "alert"} data-testid="conversation.toast">
    <span>{t(value.text)}</span>
    {!brief && <IconButton label={t("Dismiss")} onClick={onClose}><X size={15} /></IconButton>}
  </div>;
}

export type Finished = { id: string; title: string; body: string };

export function CompletionBanner({ value, onOpen, onClose }: { value: Finished; onOpen: () => void; onClose: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onClose, 8000);
    return () => clearTimeout(timer);
  }, [value, onClose]);
  return <div className="completion-banner" role="status">
    <button type="button" className="completion-open" data-testid="conversation.completionBanner" title={t("Open completed conversation")} onClick={onOpen}>
      <b className="ellipsis">{value.title}</b><span>{value.body}</span>
    </button>
    <IconButton label={t("Dismiss")} onClick={onClose}><X size={15} /></IconButton>
  </div>;
}
