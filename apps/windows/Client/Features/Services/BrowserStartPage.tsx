import { Globe2 } from "lucide-react";
import type { BrowserWebsite } from "../../../Windows/Shared/browser";
import { ServiceAvatar } from "./ServiceAvatar";
import { serviceRank } from "./ServiceListOrder";
import { t } from "../../../Windows/Renderer/L10n";

export function BrowserStartPage({ websites, open }: { websites: BrowserWebsite[]; open: (url: string) => void }) {
  if (!websites.length) return <div className="web-browser-empty" data-testid="serviceBrowser.startPageEmpty"><Globe2 size={30} /><h1>{t("No Websites")}</h1><p>{t("Enter a website address above.")}</p></div>;
  const ordered = [...websites].sort((a, b) => serviceRank(a.domain) - serviceRank(b.domain) || a.name.localeCompare(b.name));
  return <div className="web-browser-start" data-testid="serviceBrowser.startPage"><div className="website-tiles">{ordered.map(({ domain, name, url, icon }) =>
    <button key={domain} type="button" className="website-tile" data-testid={"serviceBrowser.startPage." + domain} title={new URL(url).hostname} onClick={() => open(url)}>
      <ServiceAvatar icon={icon} size={52} id={"web:" + domain} /><span className="ellipsis">{name}</span></button>)}</div></div>;
}
