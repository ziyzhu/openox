import { Download, X } from "lucide-react";
import type { BrowserDownload } from "../../../Windows/Shared/browser";
import { IconButton } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

export function BrowserDownloadsBar({ downloads, cancel }: { downloads: BrowserDownload[]; cancel: (id: string) => void }) {
  if (!downloads.length) return null;
  return <div className="web-browser-downloads">{downloads.map(({ id, name, progress }) => <div key={id} className="web-browser-download" title={name}>
    <Download size={15} aria-hidden="true" /><span className="ellipsis">{name}</span>
    <progress aria-label={t("Downloading %@", name)} data-testid={"browser.download." + id} value={progress} />
    <IconButton label={t("Cancel download")} data-testid={"browser.download.cancel." + id} onClick={() => cancel(id)}><X size={14} /></IconButton>
  </div>)}</div>;
}
