import { useEffect, useState } from "react";
import { Globe2, Maximize2 } from "lucide-react";
import { call } from "../../OxClient";
import { useAction, type Failure } from "../../UI/SettingsComponents";
import { IconButton } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

type Page = { state: "loading" } | { state: "shown"; host: string; image?: string } | { state: "unavailable" };

export function LivePageCard({ conversation, page, live, onError }: { conversation: string; page: string; live: boolean; onError: Failure }) {
  const [shown, setShown] = useState<Page>({ state: "loading" });
  const [pending, run] = useAction(onError);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    const load = () => void call("pagePreview", { conversation, page, image: live }).then(value => {
      if (!active) return;
      setShown(current => ({ state: "shown", host: value.host, image: value.image ?? (current.state === "shown" ? current.image : undefined) }));
      if (live) timer = setTimeout(load, 2000);
    }, () => { if (active) setShown({ state: "unavailable" }); });
    load();
    return () => { active = false; clearTimeout(timer); };
  }, [conversation, page, live]);
  const available = shown.state !== "unavailable";
  const open = () => void run(() => call("pageInspect", { conversation, page }));
  return <div className="live-page" data-collapsed={!live || undefined}>
    <div className="live-page-head"><Globe2 size={17} aria-hidden="true" />
      <span className="ellipsis" data-testid="conversation.serviceInspector">{shown.state === "shown" ? shown.host : available ? t("Opening page…") : t("Page unavailable")}</span>
      <IconButton label={t("View live page")} data-testid={`serviceInspector.open.${page}`} disabled={!available || pending} onClick={open}><Maximize2 size={15} /></IconButton></div>
    <div className="live-page-fold" inert={!live}><div>
      <button type="button" className="live-page-view" aria-label={t("View live page")} disabled={!available || pending} onClick={open}>
        {shown.state === "shown" && shown.image && <img src={shown.image} alt="" draggable={false} />}
      </button>
    </div></div>
  </div>;
}
