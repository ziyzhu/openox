import type { Session } from "electron";
import { registrableWebsiteSite } from "./WebsitePublicSuffixList";
import { Log } from "../../../Diagnostics/Logging";

export const ServiceWebsiteDataCoordinator = {
  browserIdentity(engine: string) {
    const [platform, products = ""] = engine.split("(KHTML, like Gecko)");
    const kept = products.trim().split(/\s+/).filter(token => /^(Chrome|Safari)\//.test(token));
    return kept.length ? `${platform}(KHTML, like Gecko) ${kept.join(" ")}` : engine;
  },

  async visitedSites(partition: Session) {
    const cookies = await partition.cookies.get({});
    const sites = [...new Set(cookies.flatMap(({ domain = "" }) => registrableWebsiteSite(domain.replace(/^\./, "").toLowerCase()) ?? []))].sort();
    Log.service.info(`ServiceManager.visitedSites records=${cookies.length} sites=${sites.length}`);
    return sites;
  },

  configure(partition: Session) {
    const identity = ServiceWebsiteDataCoordinator.browserIdentity(partition.getUserAgent());
    partition.setUserAgent(identity);
    Log.webView.info(`ServiceWebsiteData.configure userAgent=${identity}`);
  },
};
