import type { DownloadItem, Session, WebContents } from "electron";
import { isIP } from "node:net";
import { allowsResolvedAddresses, publicURL } from "./PublicWeb/WebFetchClient";
import { allowsProtectedDocument, isProtectedPartition } from "./SecretRequestGuard";

type AcceptDownload = (item: DownloadItem) => boolean;
type ProtectedPage = { download?: AcceptDownload; userHost?: string };
const sessions = new WeakMap<Session, Map<number, ProtectedPage>>();

const isUserHost = (url: URL, userHost: string | undefined) => userHost !== undefined && url.protocol === "https:" && !url.username && !url.password && url.hostname === userHost;

export function browserURL(input: string, userHost?: string) {
  const url = new URL(input);
  return isUserHost(url, userHost) ? url : publicURL(url, { httpsOnly: true, anyPort: true });
}

export function protectBrowserNavigation(contents: WebContents, page: ProtectedPage = {}) {
  let pages = sessions.get(contents.session);
  if (!pages) {
    const partition = contents.session;
    const registered = new Map<number, ProtectedPage>();
    pages = registered;
    sessions.set(contents.session, registered);
    partition.on("will-download", (event, item, source) => {
      if (source && registered.has(source.id) && !registered.get(source.id)?.download?.(item)) event.preventDefault();
    });
    partition.webRequest.onBeforeRequest((details, done) => {
      if (isProtectedPartition(partition)) return done({ cancel: !allowsProtectedDocument(partition, details.url) });
      const requester = details.webContentsId === undefined ? undefined : registered.get(details.webContentsId);
      if (!requester) return done({});
      try {
        const address = browserURL(details.url.replace(/^wss:/, "https:"), requester.userHost);
        const host = address.hostname.replace(/^\[|\]$/g, "");
        if (isIP(host) || isUserHost(address, requester.userHost)) return done({});
        const timeout = AbortSignal.timeout(8_000);
        const cancel = () => done({ cancel: true });
        timeout.addEventListener("abort", cancel, { once: true });
        void partition.resolveHost(host).then(({ endpoints }) => {
          if (!allowsResolvedAddresses(address, endpoints.map(endpoint => endpoint.address))) throw new Error("The website host did not resolve to an allowed address.");
          if (!timeout.aborted) done({});
        }).catch(() => {
          if (!timeout.aborted) cancel();
        }).finally(() => timeout.removeEventListener("abort", cancel));
      } catch { done({ cancel: true }); }
    });
  }
  const id = contents.id;
  pages.set(id, page);
  contents.once("destroyed", () => pages.delete(id));
}
