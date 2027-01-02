import { BrowserWindow, clipboard, Menu, nativeTheme, shell, WebContentsView, type MenuItemConstructorOptions, type Session, type WebContents } from "electron";
import { join } from "node:path";
import { Log, errorText } from "../../../Diagnostics/Logging";
import type { BrowserCommand, BrowserDownload, BrowserMode, BrowserState, BrowserWebsite } from "../../../Windows/Shared/browser";
import { webAddress, webURL } from "../Service";

const barHeight = 56;
const page = "ox-app://desktop/browser.html";
export const loadFailures: Record<number, string> = {
  [-105]: "The website address couldn't be found.", [-106]: "You're offline. Check your internet connection.", [-102]: "The website refused to connect.",
  [-7]: "The website took too long to respond.", [-118]: "The website took too long to respond.",
};
const commands = new Set(["ready", "back", "forward", "reload", "stop", "done", "cancel"]);
type Presentation = { mode: BrowserMode; navigate?: (url: URL) => boolean; finish?: (status: "completed" | "cancelled") => void };

function command(value: unknown): BrowserCommand | undefined {
  if (!value || typeof value !== "object") return;
  const { type, address, id, x, y } = value as Record<string, unknown>;
  if (typeof type !== "string") return;
  if (commands.has(type)) return { type } as BrowserCommand;
  if (type === "navigate" && typeof address === "string" && address.length <= 8192) return { type, address };
  if (type === "cancelDownload" && typeof id === "string" && id.length <= 64) return { type, id };
  if (type === "more" && Number.isFinite(x) && Number.isFinite(y)) return { type, x: Math.round(x as number), y: Math.round(y as number) };
}

export function typedAddress(address: string) {
  const value = address.trim();
  if (!value || /\s/.test(value)) return;
  try { return webURL(value.includes("://") ? value : "https://" + value); } catch { return; }
}

function siteTitle(window: BrowserWindow, contents: WebContents) {
  const update = () => {
    if (window.isDestroyed()) return;
    const address = contents.getURL();
    window.setTitle("Ox Browser · " + (webAddress(address) ? new URL(address).origin : "New page"));
  };
  window.on("page-title-updated", event => event.preventDefault());
  contents.on("did-navigate", update);
  update();
}

export class WebBrowser {
  readonly window: BrowserWindow;
  private readonly view: WebContentsView;
  private presentation: Presentation = { mode: "browse" };
  private failure?: string;
  private addressError?: string;
  private progress = 1;
  private downloads: BrowserDownload[] = [];
  private shown = false;
  websites?: () => BrowserWebsite[];
  cancelDownload?: (id: string) => void;

  constructor(session: Session, parent: BrowserWindow | undefined, preload?: string) {
    this.window = new BrowserWindow({ parent, width: 1040, height: 846, minWidth: 400, minHeight: 350, show: false, autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#131513" : "#f4f4ef",
      webPreferences: { preload: join(__dirname, "browser-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
    this.view = new WebContentsView({ webPreferences: { session, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      disableDialogs: true, navigateOnDragDrop: false, disableHtmlFullscreenWindowResize: true, ...preload ? { preload, nodeIntegrationInSubFrames: true } : {} } });
    this.window.contentView.addChildView(this.view);
    const contents = this.view.webContents;
    const layout = () => {
      const { width, height } = this.window.getContentBounds();
      this.view.setBounds({ x: 0, y: barHeight, width, height: Math.max(0, height - barHeight) });
    };
    layout();
    this.window.on("resize", layout);
    siteTitle(this.window, contents);
    this.window.once("closed", () => { if (!contents.isDestroyed()) contents.close(); });
    contents.once("destroyed", () => { if (!this.window.isDestroyed()) this.window.destroy(); });
    const chrome = this.window.webContents;
    chrome.setWindowOpenHandler(() => ({ action: "deny" }));
    chrome.on("will-navigate", event => event.preventDefault());
    chrome.ipc.on("ox:browser", (event, value) => {
      const received = event.senderFrame === chrome.mainFrame && event.senderFrame.url === page ? command(value) : undefined;
      if (received) this.receive(received);
    });
    contents.on("did-start-navigation", event => {
      if (!event.isMainFrame || event.isSameDocument) return;
      this.failure = undefined;
      this.progress = 0.1;
      this.update();
    });
    contents.on("did-navigate", () => { this.progress = 0.5; this.update(); });
    contents.on("did-navigate-in-page", () => this.update());
    contents.on("dom-ready", () => { this.progress = 0.8; this.update(); });
    contents.on("did-start-loading", () => this.update());
    contents.on("did-stop-loading", () => { this.progress = 1; this.update(); });
    contents.on("did-fail-load", (_event, code, _description, _url, main) => {
      if (!main || code === -3) return;
      this.failure = loadFailures[code] ?? "The website couldn't be loaded.";
      Log.webView.info(`WebBrowser.load failed mode=${this.presentation.mode} code=${code}`);
      this.update();
    });
  }

  get contents(): WebContents { return this.view.webContents; }
  get isOpen() { return !this.window.isDestroyed() && !this.contents.isDestroyed(); }

  private get address() {
    const url = this.contents.getURL();
    return webAddress(url) ? url : "";
  }

  get state(): BrowserState {
    const history = this.contents.navigationHistory;
    const url = this.address;
    return { mode: this.presentation.mode, url, loading: this.contents.isLoading(), progress: this.progress, back: history.canGoBack(), forward: history.canGoForward(),
      content: this.failure ? { kind: "failed", message: this.failure } : !url && !this.contents.isLoading() && this.websites ? { kind: "start", websites: this.websites() } : { kind: "page" },
      addressError: this.addressError, downloads: this.downloads };
  }

  update() {
    if (!this.isOpen || !this.shown) return;
    const state = this.state;
    this.view.setVisible(state.content.kind === "page");
    this.window.webContents.send("ox:browser-state", state);
  }

  setDownloads(downloads: BrowserDownload[]) {
    this.downloads = downloads;
    this.update();
  }

  present(presentation: Presentation) {
    this.presentation = presentation;
    this.window.setMenu(this.menu());
    if (!this.shown) {
      this.shown = true;
      void this.window.webContents.loadURL(page).catch(error => Log.webView.error(`WebBrowser.toolbar failed error=${errorText(error)}`));
    }
    this.update();
    this.window.show();
    this.window.focus();
    if (this.address) this.contents.focus();
  }

  hide() {
    this.window.hide();
    this.window.setMenu(null);
    this.view.setVisible(true);
  }

  reload() {
    if (this.failure && !this.address) return;
    this.contents.reload();
  }

  private receive(command: BrowserCommand) {
    const contents = this.contents;
    switch (command.type) {
    case "ready": this.update(); return;
    case "back": contents.navigationHistory.goBack(); return;
    case "forward": contents.navigationHistory.goForward(); return;
    case "reload": this.reload(); return;
    case "stop": contents.stop(); return;
    case "done": this.presentation.finish?.("completed"); return;
    case "cancel": this.presentation.finish?.("cancelled"); return;
    case "cancelDownload": this.cancelDownload?.(command.id); return;
    case "more": this.more().popup({ window: this.window, x: command.x, y: command.y }); return;
    case "navigate": this.navigate(command.address);
    }
  }

  private navigate(address: string) {
    const url = typedAddress(address);
    const { mode, navigate } = this.presentation;
    this.addressError = !url ? "Enter a valid website address." : navigate?.(url) ? undefined : "Couldn't open this address in this session.";
    if (this.addressError || !url) Log.webView.warning(`WebBrowser.address rejected mode=${mode} reason=${url ? "blocked" : "invalid"}`);
    else {
      Log.webView.info(`WebBrowser.address navigate mode=${mode} host=${url.hostname}`);
      void this.contents.loadURL(url.href).catch(() => {});
      this.contents.focus();
    }
    this.update();
  }

  private more() {
    const url = this.address;
    const shares = this.presentation.mode === "browse" || this.presentation.mode === "inspection";
    return Menu.buildFromTemplate([
      ...shares && url ? [{ label: "Copy Link", click: () => clipboard.writeText(url) }, { label: "Open in Default Browser", click: () => void shell.openExternal(url) },
        { type: "separator" as const }] : [],
      { label: "Close", click: () => this.window.close() },
    ]);
  }

  private menu() {
    const contents = this.contents;
    const { finish, mode } = this.presentation;
    const finishing: MenuItemConstructorOptions[] = finish ? [{ label: "Done", accelerator: "Ctrl+Enter", click: () => finish("completed") },
      { label: "Cancel", accelerator: "Escape", click: () => finish("cancelled") }, { type: "separator" }] : [];
    const address: MenuItemConstructorOptions[] = mode === "handoff" ? [] : [{ label: "Website address", accelerator: "Ctrl+L",
      click: () => { this.window.webContents.focus(); this.window.webContents.send("ox:browser-address"); } }];
    return Menu.buildFromTemplate([{ label: "Page", submenu: [...finishing, ...address,
      { label: "Back", accelerator: "Alt+Left", click: () => contents.navigationHistory.goBack() },
      { label: "Forward", accelerator: "Alt+Right", click: () => contents.navigationHistory.goForward() },
      { label: "Reload", accelerator: "Ctrl+R", click: () => this.reload() },
      { label: "Close", accelerator: "Ctrl+W", click: () => this.window.close() },
    ] }, { role: "editMenu" }]);
  }
}

export function popupWindow(options: Electron.BrowserWindowConstructorOptions, parent: BrowserWindow, session: Session) {
  const popup = new BrowserWindow({ ...options, parent, autoHideMenuBar: true,
    webPreferences: { ...options.webPreferences, session, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      navigateOnDragDrop: false, disableHtmlFullscreenWindowResize: true } });
  siteTitle(popup, popup.webContents);
  return popup;
}
