import { BrowserWindow, dialog, session } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Log, errorText } from "../../../Diagnostics/Logging";
import type { BrowserWebsite } from "../../../Windows/Shared/browser";
import { serviceDestination, webURL } from "../Service";
import { popupWindow, WebBrowser } from "./ServiceWebKit";
import { ServiceWebsiteDataCoordinator } from "./ServiceWebsiteDataCoordinator";

export type SignInConfirmation = { name: () => string; confirmed: () => void };

export class ServiceBrowsers {
  private readonly browsers = new Set<BrowserWindow>();
  private readonly configuredPartitions = new WeakSet<Electron.Session>();

  constructor(private readonly profileID: string, private readonly owner: () => BrowserWindow | undefined, private readonly websites: () => BrowserWebsite[]) {}

  partition() {
    const isolated = session.fromPartition("persist:ox-web-" + this.profileID);
    if (!this.configuredPartitions.has(isolated)) { ServiceWebsiteDataCoordinator.configure(isolated); this.configuredPartitions.add(isolated); }
    isolated.setPermissionRequestHandler((_view, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    return isolated;
  }

  page() { return new WebBrowser(this.partition(), this.owner(), join(__dirname, "page-preload.cjs")); }

  async clear(site: string) {
    const partition = this.partition();
    const within = (host: string) => host === site || host.endsWith("." + site);
    const cookies = (await partition.cookies.get({})).map(cookie => (cookie.domain ?? "").replace(/^\./, "")).filter(within);
    for (const browser of this.browsers) if (within(URL.parse(browser.webContents.getURL())?.hostname ?? "")) browser.destroy();
    const origins = [...new Set([site, "www." + site, ...cookies])].flatMap(host => ["https://" + host, "http://" + host]);
    await partition.clearData({ origins, originMatchingMode: "origin-in-all-contexts" });
  }

  private open(address: URL | undefined, navigate: (url: URL) => boolean, mode: "browse" | "login" | "inspection") {
    const browser = new WebBrowser(this.partition(), this.owner());
    const { window, contents } = browser;
    const allowed = (event: Electron.Event, url: string) => { try { webURL(url); } catch { event.preventDefault(); } };
    contents.on("will-navigate", allowed);
    contents.on("will-redirect", allowed);
    contents.setWindowOpenHandler(({ url, disposition }) => {
      try { if (url !== "about:blank") webURL(url); } catch { return { action: "deny" }; }
      if (disposition !== "new-window") { this.openBrowser(url); return { action: "deny" }; }
      return { action: "allow", outlivesOpener: false, createWindow: options => {
        const popup = popupWindow(options, window, contents.session);
        popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        popup.webContents.on("will-navigate", allowed);
        return popup.webContents;
      } };
    });
    this.trackDownloads(browser);
    browser.websites = this.websites;
    this.browsers.add(window);
    window.on("closed", () => this.browsers.delete(window));
    browser.present({ mode, navigate });
    if (address) void contents.loadURL(address.href).catch(error => Log.webView.warning(`Browser.open failed host=${address.hostname} error=${errorText(error)}`));
    return browser;
  }

  private trackDownloads(browser: WebBrowser) {
    const active = new Map<string, Electron.DownloadItem>();
    const { contents, window } = browser;
    const { session } = contents;
    const changed = () => browser.setDownloads([...active].map(([id, item]) => ({ id, name: item.getFilename(), progress: item.getTotalBytes() ? item.getReceivedBytes() / item.getTotalBytes() : undefined })));
    const download = (_event: Electron.Event, item: Electron.DownloadItem, source: Electron.WebContents) => {
      if (source !== contents) return;
      const id = randomUUID();
      active.set(id, item);
      item.on("updated", changed);
      item.once("done", () => { active.delete(id); changed(); });
      changed();
    };
    browser.cancelDownload = id => active.get(id)?.cancel();
    session.on("will-download", download);
    window.once("closed", () => session.removeListener("will-download", download));
  }

  openBrowser(url?: string) { this.open(url ? webURL(url) : undefined, () => true, "browse"); }

  openInspection(address: URL) { this.open(address, () => true, "inspection"); }

  openSignIn(start: URL, confirmation?: SignInConfirmation) {
    const { window } = this.open(start, () => true, "login");
    if (confirmation) window.once("closed", () => {
      const owner = this.owner();
      const options: Electron.MessageBoxOptions = { type: "question", title: "Website sign-in", message: "Did you finish signing in to " + confirmation.name() + "?",
        buttons: ["Cancel", "I signed in"], defaultId: 0, cancelId: 0 };
      if (owner && !owner.isDestroyed()) void dialog.showMessageBox(owner, options).then(({ response }) => {
        if (response === 1) confirmation.confirmed();
      });
    });
  }

  hidden(address: URL, serviceDomain?: string) {
    const browser = new BrowserWindow({ width: 1040, height: 790, show: false,
      webPreferences: { session: this.partition(), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
    const guard = (event: Electron.Event, url: string) => {
      try { if (webURL(url).origin === address.origin || serviceDomain !== undefined && serviceDestination(url, serviceDomain)) return; } catch {}
      event.preventDefault();
    };
    browser.webContents.on("will-navigate", guard);
    browser.webContents.on("will-redirect", guard);
    browser.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    this.browsers.add(browser);
    browser.on("closed", () => this.browsers.delete(browser));
    return { browser, loaded: browser.loadURL(address.href) };
  }

  async inspectPage(address: string, signal?: AbortSignal) {
    const target = webURL(address);
    if (target.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) throw new Error("Use HTTPS to inspect a website");
    signal?.throwIfAborted();
    const { browser, loaded } = this.hidden(target);
    const close = () => { if (!browser.isDestroyed()) browser.destroy(); };
    const timer = setTimeout(close, 22000);
    signal?.addEventListener("abort", close, { once: true });
    try {
      await loaded;
      const url = webURL(browser.webContents.getURL());
      const page = await browser.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => ({
        title: document.title,
        text: (document.body?.innerText ?? "").slice(0, 24000),
        links: Array.from(document.links).slice(0, 80).map(link => ({ text: link.innerText.trim().slice(0, 160), href: link.href.split(/[?#]/,1)[0] })),
        controls: Array.from(document.querySelectorAll("button, input, select, textarea")).slice(0, 80).map(element => ({
          tag: element.tagName.toLowerCase(), id: element.id, name: element.getAttribute("name"), type: element.getAttribute("type"), label: element.getAttribute("aria-label") || element.innerText?.trim().slice(0, 160)
        }))
      }))()` }]);
      return { url: url.origin + url.pathname, ...page };
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", close); close(); }
  }

  close() {
    for (const browser of this.browsers) if (!browser.isDestroyed()) browser.destroy();
  }
}
