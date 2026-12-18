import { useEffect, useState } from "react";
import { ArrowUpRight, ImageOff } from "lucide-react";
import { call } from "../../OxClient";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Button, IconButton, Modal } from "../../UI/Surfaces";
import { ZoomableImage } from "../Files/FileScreen";
import { t } from "../../../Windows/Renderer/L10n";

type LoadState = { kind: "loading" } | { kind: "ready"; url: string } | { kind: "failed" };

const loaded = new Map<string, string>();
const remember = (address: string, url: string) => {
  loaded.set(address, url);
  if (loaded.size > 24) loaded.delete(loaded.keys().next().value!);
};
const cached = (address: string): LoadState => { const url = loaded.get(address); return url ? { kind: "ready", url } : { kind: "loading" }; };

export function ImageWidgetView({ address, name, onError }: { address: string; name: string; onError: (error: unknown) => void }) {
  const [state, setState] = useState(() => cached(address));
  const [attempt, setAttempt] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  useEffect(() => {
    const known = cached(address);
    setState(known);
    if (known.kind === "ready") return;
    let current = true;
    void call("imageLoad", { url: address }).then(url => { remember(address, url); if (current) setState({ kind: "ready", url }); },
      () => { if (current) setState({ kind: "failed" }); });
    return () => { current = false; };
  }, [address, attempt]);
  switch (state.kind) {
    case "loading": return <div className="image-placeholder" role="status" aria-label={t("Loading image")}><Cells size={16} animated /></div>;
    case "failed": return <button type="button" className="image-placeholder" data-testid="conversation.message.image.retry" onClick={() => setAttempt(count => count + 1)}>
      <ImageOff size={20} aria-hidden="true" /><span>{t("Couldn’t load image")}</span><b>{t("Try Again")}</b></button>;
    case "ready": return <>
      <button type="button" className="inline-image" aria-label={t("Open image %@", name)} data-testid="conversation.message.image.open" onClick={() => setZoomed(true)}><img src={state.url} alt={name} /></button>
      {zoomed && <Modal className="right" data-mode="overlay" data-panel="true" data-size="large" aria-label={name} onDismiss={() => setZoomed(false)}>
        <div className="panel-head">
          <Button data-testid="conversation.message.image.close" onClick={() => setZoomed(false)}>{t("Close")}</Button><b className="ellipsis">{name}</b>
          <span className="spacer" />
          <IconButton label={t("Open in browser")} onClick={() => void call("openExternal", { url: address }).catch(onError)}><ArrowUpRight size={15} /></IconButton>
        </div>
        <div className="panel-body"><ZoomableImage url={state.url} name={name} /></div>
      </Modal>}
    </>;
  }
}
