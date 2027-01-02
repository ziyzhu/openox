import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import { dialog, nativeImage, type BrowserWindow, type WebContents } from "electron";
import { browserURL, protectBrowserNavigation } from "./BrowserNavigation";
import { BrowserDownloads, type SaveDownload } from "./BrowserDownloads";
import { browserPageState } from "./BrowserPageState";
import { registrableDomain, registrableWebsiteSite, websiteSite, websiteSuffixRules } from "./WebsitePublicSuffixList";
import { BrowserEventLog, type BrowserEventName, type NetworkContent } from "./BrowserEventLog";
import { ActionDenied } from "../ActionPolicy";
import { Log, errorText } from "../../../Diagnostics/Logging";
import { SecretBridge } from "./SecretBridge";
import { allowsProtectedDocument, isProtectedPartition } from "./SecretRequestGuard";
import { fileBytes } from "../../Storage/StorageRoot";
import { webAddress } from "../Service";
import { LoginCapture } from "./LoginCapture";
import { popupWindow, WebBrowser } from "./ServiceWebKit";

type ProtocolFrame = { id: string; loaderId: string; parentId?: string; url: string; urlFragment?: string; securityOrigin: string };
type FrameTree = { frame: ProtocolFrame; childFrames?: FrameTree[] };
type Document = ProtocolFrame & { frameId: string; session?: string; origin: string };
type ExecutionContext = { uniqueId: string; origin: string; frame?: string; documentId?: string; session: string };
type AuthorizeSite = (site: string, trusted: boolean) => Promise<void>;
type Interaction = "completed" | "cancelled";

export class SiteTrust {
  private readonly sites = new Set<string>();
  private readonly pending = new Map<string, Promise<void>>();

  async authorize(site: string, authorize: AuthorizeSite, signal: AbortSignal) {
    const previous = this.pending.get(site);
    const task = (async () => {
      await previous?.catch(() => {});
      signal.throwIfAborted();
      await authorize(site, this.sites.has(site));
      this.sites.add(site);
    })();
    this.pending.set(site, task);
    try { await task; }
    finally { if (this.pending.get(site) === task) this.pending.delete(site); }
  }
}
export type BrowserPage = { window: BrowserWindow; contents: WebContents };
export type PresentHandoff = (finish: (status: Interaction) => void) => (status: Interaction) => void;
export type BrowserFrame = { id: string; parentId: string | null; origin: string; isMainFrame: boolean; serviceID: string | null; attached: boolean };
export type FrameService = (origin: string) => { serviceID: string | null; attached: boolean };
const limit = 65;
const imageDimension = 1568;
const eventSource = readFileSync(join(__dirname, "browser-event-log.js"), "utf8");

function matchesURL(pattern: string, url: string) {
  const [first, ...pieces] = pattern.split("*");
  if (!pieces.length) return url === first;
  const last = pieces.pop()!;
  if (!url.startsWith(first!) || !url.endsWith(last)) return false;
  const end = url.length - last.length;
  let offset = first!.length;
  for (const piece of pieces) {
    const index = url.indexOf(piece, offset);
    if (index < 0) return false;
    offset = index + piece.length;
    if (offset > end) return false;
  }
  return offset <= end;
}

export class BrowserSession {
  readonly id = randomUUID();
  lastActiveAt = Date.now();
  lastInvocation?: { service: string; action: string };
  navigationGeneration = 0;
  private frameRevision = 0;
  private operation?: Promise<void>;
  private phase: "opening" | "idle" | "operation" | "preparingHandoff" | "handoff" = "opening";
  private readonly targetSessions = new Map<string, string>();
  private readonly targetReadiness = new Map<string, Promise<boolean>>();
  private readonly targetTracking = new Map<string, Promise<boolean>>();
  private readonly contexts = new Map<string, ExecutionContext>();
  private readonly enabled = new Map<string, Promise<void>>();
  private readonly popups = new Set<BrowserWindow>();
  private readonly events: BrowserEventLog;
  private readonly eventBinding = "oxEvent" + randomUUID().replaceAll("-", "");
  private readonly eventScripts = new Map<string, string>();
  private readonly initScripts = new Map<string, string>();
  private eventGeneration = 0;
  private initSource?: string;
  private documents = new Map<string, Document>();
  private mainFrame?: string;
  private truncated = false;
  private downloadCount = 0;
  private inspecting?: (event: Electron.Event) => void;
  private readonly downloads?: BrowserDownloads;

  constructor(readonly owner: string, private readonly browser: BrowserPage, private networkContent: NetworkContent = "omit", saveDownload?: SaveDownload, private readonly userHost?: string,
    private readonly trust = new SiteTrust()) {
    const contents = this.contents;
    this.events = new BrowserEventLog(networkContent);
    if (isProtectedPartition(contents.session)) {
      contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      this.events.paused = true;
    }
    if (saveDownload) this.downloads = new BrowserDownloads(owner, saveDownload, fields => this.events.append("download", null, fields), () => {
      if (!this.isOpen) return;
      this.window.setProgressBar(this.downloads?.size ? this.downloads.progress ?? 2 : -1);
      if (browser instanceof WebBrowser) browser.setDownloads(this.downloads?.entries ?? []);
    }, url => { this.allowed(url); });
    if (browser instanceof WebBrowser) browser.cancelDownload = id => this.downloads?.cancel(id);
    const download = (item: Electron.DownloadItem) => {
      this.downloadCount++;
      if (this.downloads) return this.downloads.accept(item);
      this.events.append("download", null, { url: this.origin(item.getURL()), disposition: "rejected" });
      return false;
    };
    protectBrowserNavigation(contents, { download, userHost });
    contents.setWindowOpenHandler(({ url, referrer }) => {
      const origin = this.origin(referrer.url);
      this.events.append("popup", origin || null, { url: origin ? url : this.origin(url), disposition: this.phase === "handoff" ? "user" : "rejected" });
      if (this.phase !== "handoff" || this.popups.size >= 3) return { action: "deny" };
      try { if (url !== "about:blank") this.allowed(url); } catch { return { action: "deny" }; }
      return { action: "allow", outlivesOpener: false, createWindow: options => {
        const popup = popupWindow(options, this.window, contents.session);
        this.popups.add(popup);
        popup.once("closed", () => this.popups.delete(popup));
        popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        protectBrowserNavigation(popup.webContents, { download, userHost });
        return popup.webContents;
      } };
    });
    contents.on("will-frame-navigate", event => {
      if (event.url === "about:blank" || !event.isMainFrame && /^(blob|data):/.test(event.url)) return;
      try { this.allowed(event.url); } catch { event.preventDefault(); }
    });
    contents.on("did-start-navigation", event => {
      if (!event.isSameDocument && event.isMainFrame) this.navigationGeneration++;
      this.frameRevision++;
    });
    contents.on("will-prevent-unload", event => {
      if (this.phase !== "handoff") event.preventDefault();
    });
    contents.on("select-bluetooth-device", (event, _devices, callback) => { event.preventDefault(); callback(""); });
    contents.on("render-process-gone", (_event, details) => this.events.append("crash", this.currentOrigin(), { failure: details.reason }));
    contents.once("destroyed", () => this.events.close(""));
    contents.debugger.attach("1.3");
    contents.debugger.on("message", (_event, method, fields, session) => {
      const key = session ?? "";
      if (method === "Target.attachedToTarget" && fields.targetInfo.type === "iframe") {
        this.frameRevision++;
        this.targetSessions.set(fields.sessionId, fields.targetInfo.targetId);
        this.targetReadiness.set(fields.sessionId, this.prepareTarget(fields.sessionId).then(() => true, () => false).finally(() => {
          if (fields.waitingForDebugger) void contents.debugger.sendCommand("Runtime.runIfWaitingForDebugger", {}, fields.sessionId).catch(() => {});
        }));
      } else if (method === "Target.detachedFromTarget") {
        this.frameRevision++;
        this.targetSessions.delete(fields.sessionId);
        this.targetReadiness.delete(fields.sessionId);
        this.targetTracking.delete(fields.sessionId);
        this.enabled.delete(fields.sessionId);
        this.eventScripts.delete(fields.sessionId);
        this.initScripts.delete(fields.sessionId);
        for (const entry of this.contexts.keys()) if (entry.startsWith(fields.sessionId + ":")) this.contexts.delete(entry);
      } else if (method === "Runtime.executionContextCreated") {
        const { id, uniqueId, origin, auxData } = fields.context;
        const frame = auxData?.frameId as string | undefined;
        this.contexts.set(key + ":" + id, { uniqueId, origin, frame, session: key, documentId: frame && auxData?.isDefault ? randomUUID() : undefined });
      } else if (method === "Runtime.executionContextDestroyed") {
        this.contexts.delete(key + ":" + fields.executionContextId);
      } else if (method === "Runtime.executionContextsCleared") {
        for (const entry of this.contexts.keys()) if (entry.startsWith(key + ":")) this.contexts.delete(entry);
      } else if (method === "Page.frameAttached" || method === "Page.frameDetached" || method === "Page.frameNavigated" ||
        method === "Page.navigatedWithinDocument") {
        this.frameRevision++;
        if (method === "Page.frameNavigated" && !key && !fields.frame.parentId) this.mainFrame = fields.frame.id;
      } else if (method === "Runtime.bindingCalled" && fields.name === this.eventBinding) {
        const context = this.contexts.get(key + ":" + fields.executionContextId);
        if (context?.frame && context.documentId && !this.events.paused && this.validOrigin(context.origin)) {
          const parent = this.documents.get(context.frame)?.parentId;
          const separator = typeof fields.payload === "string" ? fields.payload.indexOf(":") : -1;
          if (separator > 0 && fields.payload.slice(0, separator) === String(this.eventGeneration)) {
            this.events.receive(fields.payload.slice(separator + 1), context.origin, context.documentId ?? null,
              parent ? this.documents.get(parent)?.frameId ?? null : null, !key && context.frame === this.mainFrame);
          }
        }
      } else if (method === "Page.javascriptDialogOpening" && this.phase !== "handoff") {
        const origin = this.origin(fields.url);
        if (origin) this.events.append("dialog", origin, { type: fields.type, message: fields.message, disposition: "dismissed" });
        void contents.debugger.sendCommand("Page.handleJavaScriptDialog", { accept: false }, session).catch(() => {});
      } else if (method === "Page.fileChooserOpened" && !this.events.paused) {
        const context = [...this.contexts.values()].find(item => item.documentId && item.frame === fields.frameId && item.session === key);
        if (context && this.validOrigin(context.origin)) {
          this.events.append("filechooser", context.origin, { isMultiple: fields.mode === "selectMultiple", disposition: "cancelled" }, context.documentId);
        }
      }
    });
  }

  private get window() { return this.browser.window; }
  private get contents() { return this.browser.contents; }
  get isOpen() { return !this.window.isDestroyed() && !this.contents.isDestroyed(); }
  get isIdle() { return this.phase === "idle" && !this.events.waiting && !this.contents.isLoading(); }

  private allowed(url: string) { return browserURL(url, this.userHost); }

  private validOrigin(raw: string) {
    try { return this.allowed(raw).origin === raw; }
    catch { return false; }
  }

  private currentOrigin() {
    return this.origin(this.contents.getURL());
  }

  private origin(url: string) {
    try { return this.allowed(url).origin; }
    catch { return ""; }
  }

  private attachFrames(session?: string) {
    return this.contents.debugger.sendCommand("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true,
      flatten: true, filter: [{ type: "iframe" }, { exclude: true }] }, session);
  }

  private async prepareTarget(session?: string) {
    const signal = AbortSignal.timeout(4000);
    await Promise.race([
      this.configureTarget(signal, session),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("Browser frame setup timed out.")), { once: true })),
    ]);
  }

  private async configureTarget(signal: AbortSignal, session?: string) {
    const debug = this.contents.debugger;
    await this.attachFrames(session);
    await debug.sendCommand("Page.enable", {}, session);
    if (!isProtectedPartition(this.contents.session)) {
      await debug.sendCommand("Runtime.addBinding", { name: this.eventBinding }, session);
      signal.throwIfAborted();
      await this.configureRecording(session);
      signal.throwIfAborted();
      await this.configureInitScript(session);
    }
    signal.throwIfAborted();
    const runtime = debug.sendCommand("Runtime.enable", {}, session).then(() => {});
    this.enabled.set(session ?? "", runtime);
    await runtime;
    await debug.sendCommand("Page.setInterceptFileChooserDialog", { enabled: this.phase !== "handoff" }, session);
  }

  private async configureRecording(session?: string) {
    const debug = this.contents.debugger;
    const key = session ?? "";
    const previous = this.eventScripts.get(key);
    if (previous) await debug.sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier: previous }, session);
    const control = { active: !this.events.paused, includeBodies: this.networkContent === "embed", generation: this.eventGeneration };
    const source = `(() => {
      const send = globalThis[${JSON.stringify(this.eventBinding)}];
      delete globalThis[${JSON.stringify(this.eventBinding)}];
      const control = ${JSON.stringify(control)};
      control.since = performance.now();
      ${eventSource}(control, value => send(control.generation + ":" + JSON.stringify(value)), () => null);
    })();`;
    const { identifier } = await debug.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source }, session);
    this.eventScripts.set(key, identifier);
  }

  private async configureInitScript(session?: string) {
    const debug = this.contents.debugger;
    const key = session ?? "";
    const previous = this.initScripts.get(key);
    if (previous) {
      await debug.sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier: previous }, session);
      this.initScripts.delete(key);
    }
    if (this.initSource) {
      const { identifier } = await debug.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: this.initSource }, session);
      this.initScripts.set(key, identifier);
    }
  }

  async open(url: string, signal: AbortSignal) {
    try {
      await this.contents.loadURL("about:blank");
      signal.throwIfAborted();
      await this.prepareTarget();
      await this.load(url, signal);
      const docs = await this.discover();
      const main = docs.find(frame => frame.id === this.mainFrame);
      if (!main) throw new Error("The page did not open a readable document.");
      this.phase = "idle";
      return { pageId: this.id, mainFrameId: main.frameId };
    } catch (error) { this.destroy(); throw error; }
  }

  describe(owner: string) {
    const owned = owner === this.owner;
    const url = this.contents.getURL();
    return { pageId: this.id, url: url ? owned ? url : new URL(url).origin : null, title: owned ? this.contents.getTitle() : "",
      isLoading: this.contents.isLoading(), busy: !this.isIdle, owned, lastActiveAt: new Date(this.lastActiveAt).toISOString() };
  }

  private async settled(signal: AbortSignal) {
    const aborted = Promise.withResolvers<void>();
    const abort = () => aborted.resolve();
    signal.addEventListener("abort", abort, { once: true });
    try { await Promise.race([this.operation, aborted.promise]); }
    finally { signal.removeEventListener("abort", abort); }
  }

  async run<T>(signal: AbortSignal, operation: () => Promise<T>) {
    while (this.phase === "operation" && this.isOpen && !signal.aborted) await this.settled(signal);
    signal.throwIfAborted();
    if (this.phase !== "idle" || !this.isOpen) throw new Error("The selected page is busy or unavailable.");
    const { promise, resolve } = Promise.withResolvers<void>();
    this.operation = promise;
    this.phase = "operation";
    this.lastActiveAt = Date.now();
    try { return await operation(); }
    finally { this.phase = "idle"; this.lastActiveAt = Date.now(); resolve(); }
  }

  private async load(url: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const address = this.allowed(url);
    const stop = () => { if (this.isOpen) this.contents.stop(); };
    signal.addEventListener("abort", stop, { once: true });
    const downloads = this.downloadCount;
    try {
      await this.contents.loadURL(address.href).catch(async error => {
        if (this.downloadCount === downloads && /ERR_FAILED/.test(errorText(error))) await new Promise(resolve => setTimeout(resolve, 300));
        if (this.downloadCount > downloads && /ERR_(ABORTED|FAILED) \(-[23]\)/.test(errorText(error))) {
          throw new Error(address.host + " started a download." + (this.downloads ? " It is saved into this conversation when it finishes." : ""));
        }
        return this.replaced(error, signal);
      });
      signal.throwIfAborted();
      return { url: this.allowed(this.contents.getURL()).href };
    } finally { signal.removeEventListener("abort", stop); }
  }

  private async replaced(error: unknown, signal: AbortSignal) {
    if (!this.isOpen || signal.aborted || !/ERR_ABORTED \(-3\)/.test(errorText(error))) throw error;
    const contents = this.contents;
    const outcome = await new Promise<boolean>(resolve => {
      const done = (value: boolean) => {
        clearTimeout(idle);
        clearTimeout(limit);
        contents.removeListener("did-start-navigation", started);
        contents.removeListener("did-finish-load", finished);
        contents.removeListener("did-fail-load", failed);
        signal.removeEventListener("abort", aborted);
        resolve(value);
      };
      const started = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => { if (details.isMainFrame && !details.isSameDocument) clearTimeout(idle); };
      const finished = () => done(true);
      const failed = (_event: Electron.Event, code: number, _description: string, _url: string, mainFrame: boolean) => { if (mainFrame && code !== -3) done(false); };
      const aborted = () => done(false);
      const idle = setTimeout(() => done(!contents.isLoadingMainFrame() && !!contents.getURL() && contents.getURL() !== "about:blank"), contents.isLoadingMainFrame() ? 15_000 : 500);
      const limit = setTimeout(() => done(false), 15_000);
      contents.on("did-start-navigation", started);
      contents.on("did-finish-load", finished);
      contents.on("did-fail-load", failed);
      signal.addEventListener("abort", aborted, { once: true });
    });
    if (!outcome) throw error;
    Log.webView.info(`BrowserSession.load replaced navigation settled url=${this.allowed(contents.getURL()).origin}`);
  }

  async goto(url: string, signal: AbortSignal) {
    return this.run(signal, () => this.load(url, signal));
  }

  async waitForURL(pattern: string | undefined, signal: AbortSignal, trigger?: () => void) {
    signal.throwIfAborted();
    const contents = this.contents;
    if (pattern && !contents.isLoadingMainFrame() && matchesURL(pattern, contents.getURL())) return { url: contents.getURL() };
    if (!pattern && !trigger && !contents.isLoadingMainFrame() && contents.getURL()) return { url: contents.getURL() };
    return new Promise<{ url: string }>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        contents.removeListener("did-finish-load", finished);
        contents.removeListener("did-navigate-in-page", sameDocument);
        contents.removeListener("did-fail-load", failed);
        contents.removeListener("destroyed", closed);
      };
      const abort = () => { cleanup(); reject(signal.reason); };
      const closed = () => { cleanup(); reject(new Error("The selected page was closed.")); };
      const failed = (_event: Electron.Event, number: number, description: string, _url: string, main: boolean) => {
        if (!main || number === -3) return;
        cleanup();
        reject(new Error("Browser navigation failed: " + description));
      };
      const finished = () => {
        const url = contents.getURL();
        if (!url || pattern && !matchesURL(pattern, url)) return;
        cleanup();
        resolve({ url });
      };
      const sameDocument = (_event: Electron.Event, _url: string, main: boolean) => { if (main) finished(); };
      contents.on("did-finish-load", finished);
      contents.on("did-navigate-in-page", sameDocument);
      contents.on("did-fail-load", failed);
      contents.on("destroyed", closed);
      signal.addEventListener("abort", abort, { once: true });
      try { trigger?.(); } catch (error) { cleanup(); reject(error); }
    });
  }

  async reload(fromOrigin: boolean, signal: AbortSignal) {
    return this.run(signal, () => this.waitForURL(undefined, signal, () => {
      if (fromOrigin) this.contents.reloadIgnoringCache(); else this.contents.reload();
    }));
  }

  async history(direction: "goBack" | "goForward", signal: AbortSignal) {
    return this.run(signal, async () => {
      const history = this.contents.navigationHistory;
      if (direction === "goBack" ? !history.canGoBack() : !history.canGoForward()) return { navigated: false, url: null };
      return { navigated: true, ...await this.waitForURL(undefined, signal, () => history[direction]()) };
    });
  }

  private async discover() {
    if (!this.isOpen || !this.contents.debugger.isAttached()) throw new Error("The selected page is closed.");
    const generation = this.navigationGeneration;
    const debug = this.contents.debugger;
    const root: FrameTree = (await debug.sendCommand("Page.getFrameTree")).frameTree;
    const trees = new Map<string, { tree: FrameTree; session: string }>();
    const children = [...this.targetSessions.entries()].slice(0, limit);
    await Promise.all(children.map(async ([session, target]) => {
      if (!await this.targetReadiness.get(session)) return;
      const result = await debug.sendCommand("Page.getFrameTree", {}, session).catch(() => null);
      if (result?.frameTree?.frame?.id === target) trees.set(target, { tree: result.frameTree, session });
    }));
    if (!this.isOpen || generation !== this.navigationGeneration) throw new Error("The page navigated. List its frames again.");
    const found = new Map<string, Document>();
    this.truncated = this.targetSessions.size > trees.size;
    const append = (tree: FrameTree, session?: string) => {
      const entry = trees.get(tree.frame.id);
      if (entry && entry.session !== session) return append(entry.tree, entry.session);
      const frame = tree.frame;
      if (found.has(frame.id)) return;
      if (found.size >= limit) { this.truncated = true; return; }
      const previous = this.documents.get(frame.id);
      const origin = frame.securityOrigin === "://" ? "null" : frame.securityOrigin;
      const sameDocument = previous && previous.loaderId === frame.loaderId && previous.session === session && previous.origin === origin;
      const context = [...this.contexts.values()].find(item => item.documentId && item.frame === frame.id && item.session === (session ?? "") && item.origin === origin);
      found.set(frame.id, { ...frame, origin, session, frameId: sameDocument ? previous.frameId : context?.documentId ?? randomUUID() });
      for (const child of tree.childFrames ?? []) append(child, session);
    };
    append(root);
    for (const { tree, session } of trees.values()) append(tree, session);
    this.mainFrame = root.frame.id;
    this.documents = found;
    return [...found.values()];
  }

  knowsFrame(id: string) {
    return [...this.documents.values()].some(document => document.frameId === id);
  }

  async frames(service: FrameService) {
    const docs = await this.discover();
    const visible = docs.filter(frame => webAddress(frame.origin));
    const visibleIds = new Set(visible.map(frame => frame.id));
    const list: BrowserFrame[] = visible.map(frame => ({
      id: frame.frameId, parentId: frame.parentId && visibleIds.has(frame.parentId) ? this.documents.get(frame.parentId)?.frameId ?? null : null,
      origin: frame.origin, isMainFrame: frame.id === this.mainFrame, ...service(frame.origin),
    }));
    return { frames: list, framesTruncated: this.truncated || visible.length !== docs.length };
  }

  async requireFrame(id: string) {
    if (this.contents.isLoadingMainFrame()) throw new Error("The page is still navigating. List its frames when it finishes.");
    const frame = (await this.discover()).find(frame => frame.frameId === id);
    if (!frame || !webAddress(frame.origin)) throw new Error("The selected frame is unavailable. List the page’s frames and select a fresh frameId.");
    return frame;
  }

  private async evaluate(id: string, expression: string, signal: AbortSignal, mode: "action" | "read") {
    signal.throwIfAborted();
    const frame = await this.requireFrame(id);
    const debug = this.contents.debugger;
    const key = frame.session ?? "";
    let runtime = this.enabled.get(key);
    if (!runtime) {
      runtime = debug.sendCommand("Runtime.enable", {}, frame.session).then(() => {});
      this.enabled.set(key, runtime);
    }
    await runtime;
    const { executionContextId } = await debug.sendCommand("Page.createIsolatedWorld", { frameId: frame.id, worldName: "OpenOx:" + id }, frame.session);
    const uniqueContextId = this.contexts.get(key + ":" + executionContextId)?.uniqueId;
    if (!uniqueContextId) throw new Error("The frame execution context is unavailable.");
    await this.requireFrame(id);
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const cancelled = Promise.withResolvers<never>();
    const stop = () => {
      if (mode === "action") this.destroy();
      cancelled.reject(deadline.reason);
    };
    deadline.addEventListener("abort", stop, { once: true });
    let reply;
    try {
      reply = await Promise.race([cancelled.promise, debug.sendCommand("Runtime.evaluate", { expression, uniqueContextId,
        awaitPromise: true, returnByValue: true, timeout: 2500 }, frame.session)]);
    } finally { deadline.removeEventListener("abort", stop); }
    signal.throwIfAborted();
    await this.requireFrame(id);
    if (reply.exceptionDetails) throw new Error(String(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text).slice(0, 1200));
    return reply.result.value ?? null;
  }

  async withFrame<T>(id: string, signal: AbortSignal, use: (frame: Document, evaluate: (expression: string) => Promise<unknown>) => Promise<T>, mode: "action" | "read" = "action") {
    return this.run(signal, async () => {
      const frame = await this.requireFrame(id);
      return use(frame, expression => this.evaluate(id, expression, signal, mode));
    });
  }

  async prepareProtectedLogin(id: string, address: URL, expression: string, signal: AbortSignal,
    retrieve: (reference: unknown, active: AbortSignal) => Promise<string | Record<string, string>>) {
    return this.run(signal, async () => {
      signal.throwIfAborted();
      const contents = this.contents;
      const frame = await this.requireFrame(id);
      if (frame.id !== this.mainFrame || frame.origin !== address.origin || new URL(contents.getURL()).href !== address.href ||
        !allowsProtectedDocument(contents.session, frame.origin)) {
        throw new Error("Use the protected website’s main document for private sign-in.");
      }
      if (!this.events.paused) throw new Error("Private sign-in requires an isolated Browser instance.");
      const document = await this.requireFrame(id);
      if (document.origin !== frame.origin) throw new Error("The protected document changed.");
      const debug = contents.debugger;
      const key = frame.session ?? "";
      const generation = this.navigationGeneration;
      const world = "OpenOxSecret:" + randomUUID();
      const { executionContextId } = await debug.sendCommand("Page.createIsolatedWorld", { frameId: frame.id, worldName: world }, frame.session);
      const context = this.contexts.get(key + ":" + executionContextId);
      if (!context || context.frame !== frame.id || context.origin !== frame.origin || context.session !== key) {
        throw new Error("The private sign-in context is unavailable.");
      }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const current = () => this.isOpen && this.phase === "operation" && generation === this.navigationGeneration &&
        this.contexts.get(key + ":" + executionContextId) === context && allowsProtectedDocument(contents.session, frame.origin);
      const sender = { documentID: frame.frameId, contextID: context.uniqueId, sessionID: key, origin: frame.origin };
      const bridge = new SecretBridge(sender, deadline, current, async reference => {
        if (!current()) throw new Error("The protected document changed.");
        return retrieve(reference, deadline);
      });
      const run = (source: string, awaitPromise: boolean) => debug.sendCommand("Runtime.evaluate", {
        expression: source, uniqueContextId: context.uniqueId, awaitPromise, returnByValue: true, timeout: 2500,
      }, frame.session);
      const receive = (_event: Electron.Event, method: string, fields: Record<string, unknown>, session?: string) => {
        if (method !== "Runtime.bindingCalled" || fields.name !== bridge.name || (session ?? "") !== key ||
          fields.executionContextId !== executionContextId || typeof fields.payload !== "string") return;
        void bridge.receive(sender, fields.payload).then(async reply => {
          if (reply && !deadline.aborted && current()) await run(bridge.reply(reply), false);
        }).catch(() => {});
      };
      const cancelled = Promise.withResolvers<never>();
      void cancelled.promise.catch(() => {});
      const cancel = () => { this.destroy(); cancelled.reject(deadline.reason); };
      await debug.sendCommand("Runtime.addBinding", { name: bridge.name, executionContextName: world }, frame.session);
      debug.on("message", receive);
      deadline.addEventListener("abort", cancel, { once: true });
      try {
        deadline.throwIfAborted();
        if (!current()) throw new Error("The protected document changed.");
        const setup = await Promise.race([cancelled.promise, run(`if (location.origin !== ${JSON.stringify(frame.origin)}) throw Error("Origin changed");\n` + bridge.runtime(), false)]);
        if (setup.exceptionDetails) throw new Error("Private sign-in could not prepare the protected document.");
        const result = await Promise.race([cancelled.promise, run(`(async () => {
          try { return await (${expression}) === null; }
          catch { return false; }
        })()`, true)]);
        deadline.throwIfAborted();
        if (generation !== this.navigationGeneration) return { status: "navigated" as const };
        if (!current() || result.exceptionDetails || result.result.value !== true) throw new Error("The website could not complete this private sign-in step.");
        return { status: "completed" as const };
      } catch {
        deadline.throwIfAborted();
        if (this.isOpen && generation !== this.navigationGeneration) return { status: "navigated" as const };
        throw new Error("The website could not complete this private sign-in step.");
      } finally {
        deadline.removeEventListener("abort", cancel);
        debug.removeListener("message", receive);
        if (this.isOpen) await debug.sendCommand("Runtime.removeBinding", { name: bridge.name }, frame.session).catch(() => {});
      }
    });
  }

  async finishProtectedLogin(navigated: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    const contents = this.contents;
    if (!navigated && !contents.isLoadingMainFrame()) {
      const first = AbortSignal.any([signal, AbortSignal.timeout(500)]);
      await new Promise<void>(resolve => {
        const finish = () => {
          contents.removeListener("did-start-navigation", started);
          first.removeEventListener("abort", finish);
          resolve();
        };
        const started = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
          if (event.isMainFrame && !event.isSameDocument) finish();
        };
        contents.on("did-start-navigation", started);
        first.addEventListener("abort", finish, { once: true });
      });
    }
    signal.throwIfAborted();
    return this.waitForURL(undefined, signal);
  }

  private async withSiteFrame<T>(id: string, authorize: (site: string, trusted: boolean) => Promise<void>, signal: AbortSignal,
    mode: "action" | "read", operation: (evaluate: (expression: string) => Promise<unknown>) => Promise<T>) {
    return this.withFrame(id, signal, async (selected, evaluate) => {
      const top = this.allowed(this.contents.getURL());
      for (const site of new Set([websiteSite(top.origin), websiteSite(selected.origin)])) {
        await this.trust.authorize(site, authorize, signal);
        await this.requireFrame(id);
        if (this.allowed(this.contents.getURL()).origin !== top.origin) throw new Error("The page navigated during approval.");
      }
      return operation(evaluate);
    }, mode);
  }

  async executeScript(id: string, script: string, authorize: (site: string, trusted: boolean) => Promise<void>, signal: AbortSignal) {
    return this.withSiteFrame(id, authorize, signal, "action", async evaluate => {
      const result = await evaluate("(async () => {\n" + script + "\n})()");
      if (JSON.stringify(result).length > 300000) throw new Error("The browser result exceeded its size limit.");
      return result;
    });
  }

  private async authorizeEventSites(sites: Iterable<string>, authorize: AuthorizeSite, signal: AbortSignal) {
    const unique = new Set(sites);
    for (const site of unique) {
      signal.throwIfAborted();
      if (!this.isOpen || this.phase === "preparingHandoff" || this.phase === "handoff") throw new Error("Wait until the page is available.");
      await this.trust.authorize(site, authorize, signal);
    }
    for (const site of unique) await authorize(site, true);
    signal.throwIfAborted();
    if (!this.isOpen || this.phase === "preparingHandoff" || this.phase === "handoff") throw new Error("Wait until the page is available.");
  }

  private eventSites(record: { site: string; targetSite?: unknown; requestSite?: unknown }) {
    const targets = [record.targetSite, record.requestSite].filter((site): site is string => typeof site === "string");
    return [record.site, ...targets];
  }

  async readEvents(input: { after?: string; event?: BrowserEventName; limit?: number }, authorize: AuthorizeSite, signal: AbortSignal) {
    const origin = this.currentOrigin();
    if (!origin) throw new Error("The page does not have an authorized website.");
    const current = websiteSite(origin);
    const result = this.events.read(input.after, input.event, input.limit);
    const sites = new Set(result.events.flatMap(record => this.eventSites(record)));
    sites.delete(current);
    if (sites.size > 16) throw new Error("Read fewer events at once to authorize their sites.");
    await this.authorizeEventSites([current], authorize, signal);
    const withheld = new Set<string>();
    for (const site of sites) {
      try { await this.authorizeEventSites([site], authorize, signal); }
      catch (error) { if (!(error instanceof ActionDenied)) throw error; withheld.add(site); }
    }
    await this.authorizeEventSites([current], authorize, signal);
    for (const site of sites) {
      if (withheld.has(site)) continue;
      try { await authorize(site, true); }
      catch (error) { if (!(error instanceof ActionDenied)) throw error; withheld.add(site); }
    }
    signal.throwIfAborted();
    if (!this.isOpen || this.phase === "preparingHandoff" || this.phase === "handoff") throw new Error("Wait until the page is available.");
    if (origin !== this.currentOrigin()) throw new Error("The page navigated during approval.");
    const events = result.events.filter(record => this.eventSites(record).every(site => !withheld.has(site)));
    return { ...result, events, ...(events.length < result.events.length ? { withheld: result.events.length - events.length } : {}) };
  }

  async waitForEvent(event: BrowserEventName, timeoutMs: number, authorize: AuthorizeSite, signal: AbortSignal) {
    const origin = this.currentOrigin();
    if (!origin) throw new Error("The page does not have an authorized website.");
    const site = websiteSite(origin);
    await this.authorizeEventSites([site], authorize, signal);
    const result = await this.events.next(event, timeoutMs, signal);
    if (result.event === "close" && result.site === site) await authorize(site, true);
    else await this.authorizeEventSites(this.eventSites(result), authorize, signal);
    signal.throwIfAborted();
    return result;
  }

  async readEventBody(id: string, mode: "raw" | "shape", authorize: AuthorizeSite, signal: AbortSignal) {
    const record = this.events.record(id);
    const origin = this.currentOrigin();
    if (!origin) throw new Error("The page does not have an authorized website.");
    await this.authorizeEventSites([websiteSite(origin), ...this.eventSites(record)], authorize, signal);
    if (origin !== this.currentOrigin()) throw new Error("The page navigated during approval.");
    return this.events.body(this.events.record(id), mode);
  }

  async addInitScript(script: string, domains: string[], authorize: AuthorizeSite, signal: AbortSignal) {
    const hosts = [...new Set(domains.map(domain => domain.trim().toLowerCase()))].sort();
    const sites = hosts.map(host => /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ? registrableWebsiteSite(host) : undefined);
    if (!hosts.length || hosts.length > 50 || sites.some(site => !site) || Buffer.byteLength(script) > 100_000) {
      throw new Error("Use valid document-start script domains and at most 100,000 bytes of JavaScript.");
    }
    const action = compileFunction(script, []).toString();
    return this.run(signal, async () => {
      await this.authorizeEventSites(sites as string[], authorize, signal);
      this.initSource = `(() => {
        const host = location.hostname.toLowerCase();
        const scopes = ${JSON.stringify(hosts.map((host, index) => [host, sites[index]]))};
        const site = (${registrableDomain.toString()})(host, new Set(${JSON.stringify(websiteSuffixRules(hosts))}));
        if (scopes.some(([domain, approvedSite]) => host === domain || site === approvedSite && host.endsWith("." + domain))) {
          (${action})();
        }
      })();`;
      try {
        await this.updateInitScripts();
        return await this.waitForURL(undefined, signal, () => this.contents.reload());
      } catch (error) { this.destroy(); throw error; }
    });
  }

  private targetUpdates(update: (session?: string) => Promise<unknown>) {
    const signal = AbortSignal.timeout(5000);
    const updates = Promise.all([update(), ...[...this.targetSessions.keys()].map(async session => {
      const ready = await this.targetReadiness.get(session);
      if (!this.targetSessions.has(session)) return;
      if (!ready) throw new Error("An embedded frame could not be prepared for the Browser operation.");
      await update(session).catch(error => { if (this.targetSessions.has(session)) throw error; });
    })]);
    return Promise.race([updates, new Promise<never>((_, reject) => signal.addEventListener("abort",
      () => reject(new Error("Browser frame update timed out.")), { once: true }))]);
  }

  private updateInitScripts() {
    return this.targetUpdates(session => this.configureInitScript(session));
  }

  private async setEventRecording(paused: boolean) {
    this.events.paused = paused;
    this.eventGeneration++;
    const debug = this.contents.debugger;
    await this.targetUpdates(session => this.configureRecording(session));
    const documents = await this.discover();
    const contexts = [...this.contexts.values()];
    const current = documents.flatMap(document => {
      if (!this.validOrigin(document.origin)) return [];
      const context = contexts.findLast(item => item.frame === document.id && item.session === (document.session ?? "") && item.origin === document.origin);
      return context ? [context] : [];
    });
    await Promise.all(current.map(context =>
      debug.sendCommand("Runtime.evaluate", {
        expression: `if (globalThis.__oxEventControl) Object.assign(globalThis.__oxEventControl, {
          active: ${!paused}, generation: ${this.eventGeneration}, since: performance.now()
        });`,
        uniqueContextId: context.uniqueId,
        timeout: 1500,
      }, context.session || undefined).catch(error => {
        if ([...this.contexts.values()].includes(context) &&
          !(error instanceof Error && /Cannot find context|Execution context was destroyed/.test(error.message))) throw error;
      })));
  }

  async snapshot(id: string, selector: string | undefined, service: FrameService, authorize: (site: string, trusted: boolean) => Promise<void>, signal: AbortSignal) {
    return this.withSiteFrame(id, authorize, signal, "read", async evaluate => {
      const document = await evaluate(browserPageState(selector));
      const page = this.describe(this.owner);
      const frames = await this.frames(service);
      if (!frames.frames.some(item => item.id === id)) throw new Error("The document changed during snapshot. List its frames again.");
      return { pageID: this.id, navigationGeneration: this.navigationGeneration, url: page.url, title: page.title,
        estimatedProgress: page.isLoading ? 0 : 1, isLoading: page.isLoading,
        hasOnlySecureContent: frames.frames.every(frame => frame.origin.startsWith("https:")), isBlockedByScreenTime: false,
        fullscreenState: "notInFullscreen" as const, frameId: id, ...frames, document };
    });
  }

  async exportPage(action: "pdf" | "screenshot", authorize: (site: string, trusted: boolean) => Promise<void>, signal: AbortSignal) {
    return this.run(signal, async () => {
      const state = async () => {
        signal.throwIfAborted();
        if (!this.isOpen || this.contents.isLoadingMainFrame()) throw new Error("The page is still navigating.");
        const url = this.allowed(this.contents.getURL()).href;
        const revision = this.frameRevision;
        const frames = await this.discover();
        if (revision !== this.frameRevision) throw new Error("The page changed during export. Select the page again.");
        if (this.truncated) throw new Error("Could not authorize all embedded documents in this page export.");
        const sessions = [...new Set(frames.flatMap(frame => frame.session ? [frame.session] : []))];
        const tracked = await Promise.all(sessions.map(session => {
          let ready = this.targetTracking.get(session);
          if (!ready) {
            ready = this.contents.debugger.sendCommand("Page.enable", {}, session).then(() => true, () => false);
            this.targetTracking.set(session, ready);
          }
          return ready;
        }));
        if (tracked.includes(false) || revision !== this.frameRevision) throw new Error("The page changed during export. Select the page again.");
        const sites = new Set([websiteSite(url)]);
        for (const frame of frames) {
          const address = URL.parse(frame.url);
          if (!address) throw new Error("Could not authorize an embedded document in this page export.");
          for (const origin of [frame.origin, address.origin]) if (webAddress(origin)) sites.add(websiteSite(origin));
          if (!["https:", "http:", "about:", "blob:", "data:"].includes(address.protocol)) {
            throw new Error("Could not authorize an embedded document in this page export.");
          }
        }
        return { url, revision, documents: JSON.stringify(frames.map(frame => frame.frameId).sort()), sites };
      };
      const selected = await state();
      const unchanged = async () => {
        const current = await state();
        if (selected.url !== current.url || selected.revision !== current.revision || selected.documents !== current.documents) {
          throw new Error("The page changed during export. Select the page again.");
        }
      };
      for (const site of selected.sites) {
        await this.trust.authorize(site, authorize, signal);
        await unchanged();
      }
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(30_000);
      const deadline = AbortSignal.any([signal, timeout]);
      const expired = Promise.withResolvers<never>();
      const stop = () => { expired.reject(timeout.reason); this.destroy(); };
      timeout.addEventListener("abort", stop, { once: true });
      const contents = this.contents;
      const throttling = contents.getBackgroundThrottling();
      try {
        contents.setBackgroundThrottling(false);
        const captured = await Promise.race([action === "pdf" ? this.exportPDF(deadline) : this.screenshot(), expired.promise]);
        await unchanged();
        for (const site of selected.sites) await authorize(site, true);
        await unchanged();
        return { url: selected.url, sites: selected.sites, ...captured };
      } finally {
        timeout.removeEventListener("abort", stop);
        if (!contents.isDestroyed()) contents.setBackgroundThrottling(throttling);
      }
    });
  }

  private async exportPDF(signal: AbortSignal) {
    const data = await this.contents.printToPDF({ printBackground: true, preferCSSPageSize: true });
    signal.throwIfAborted();
    if (data.byteLength > fileBytes) throw new Error("The browser PDF exceeds 32 MiB.");
    return { contentType: "application/pdf" as const, data };
  }

  private async screenshot() {
    const contents = this.contents;
    const debug = contents.debugger;
    const { cssLayoutViewport } = await debug.sendCommand("Page.getLayoutMetrics");
    const { width: windowWidth, height: windowHeight } = this.window.getBounds();
    const width = cssLayoutViewport?.clientWidth || Math.max(windowWidth, 1040);
    const height = cssLayoutViewport?.clientHeight || Math.max(windowHeight, 790);
    const emulate = !cssLayoutViewport?.clientWidth || !cssLayoutViewport?.clientHeight;
    try {
      if (emulate) await debug.sendCommand("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      const { cssContentSize: size } = await debug.sendCommand("Page.getLayoutMetrics");
      const fullWidth = Math.max(width, Math.ceil(size?.width)), fullHeight = Math.max(height, Math.ceil(size?.height));
      if (!(fullWidth > 0 && fullHeight > 0 && Number.isSafeInteger(fullWidth) && Number.isSafeInteger(fullHeight))) {
        throw new Error("The page does not have a capturable size.");
      }
      const scale = Math.min(1, imageDimension / Math.max(fullWidth, fullHeight));
      await debug.sendCommand("Emulation.setDeviceMetricsOverride", { width: fullWidth, height: fullHeight, mobile: false, deviceScaleFactor: scale });
      const captured = await contents.capturePage(undefined, { stayAwake: true });
      const png = captured.toPNG();
      const image = nativeImage.createFromBuffer(png);
      if (image.isEmpty()) throw new Error("The browser did not generate an image.");
      const dimensions = image.getSize();
      if (Math.max(dimensions.width, dimensions.height) <= imageDimension) return { contentType: "image/png" as const, data: png, ...dimensions };
      const reduced = image.resize(dimensions.width >= dimensions.height ? { width: imageDimension, quality: "best" } : { height: imageDimension, quality: "best" });
      return { contentType: "image/png" as const, data: reduced.toPNG(), ...reduced.getSize() };
    } finally { if (!contents.isDestroyed()) await debug.sendCommand("Emulation.clearDeviceMetricsOverride"); }
  }

  async loginResult(service: FrameService, serviceID: string, signal: AbortSignal) {
    const result = { interaction: "automatic", authentication: "unverified" };
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    try {
      if (this.contents.isLoadingMainFrame()) await this.waitForURL(undefined, timeout);
      const generation = this.navigationGeneration;
      const state = await this.frames(service);
      const main = state.frames.find(frame => frame.isMainFrame);
      let document = null;
      if (main?.serviceID === serviceID) {
        const observed = await this.evaluate(main.id, browserPageState(), timeout, "read") as {
          headings: string[]; messages: string[]; controls: Record<string, unknown>[]; truncated: boolean;
        };
        document = { headings: observed.headings.slice(0, 3), messages: observed.messages.slice(0, 3),
          controls: observed.controls.slice(0, 16).map(control => Object.fromEntries(
            Object.entries(control).filter(([key]) => ["type", "label", "disabled", "invalid"].includes(key)))),
          truncated: observed.truncated || observed.headings.length > 3 || observed.messages.length > 3 || observed.controls.length > 16 };
      }
      if (generation !== this.navigationGeneration) return result;
      return { ...result, page: { pageID: this.id, navigationGeneration: generation, isLoading: this.contents.isLoading(), ...state, document } };
    } catch {
      signal.throwIfAborted();
      return result;
    }
  }

  get host() { return URL.parse(this.contents.getURL())?.host ?? ""; }

  captureLogin() { return new LoginCapture(this.contents); }

  async thumbnail() {
    const { data } = await this.contents.debugger.sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 70 }) as { data: string };
    return "data:image/jpeg;base64," + data;
  }

  inspect() {
    if (!this.isOpen || !(this.browser instanceof WebBrowser)) throw new Error("Page unavailable");
    const { browser, window } = this;
    if (this.phase === "handoff") { window.show(); window.focus(); return; }
    if (this.phase === "opening" || this.phase === "preparingHandoff") throw new Error("Wait until the page is available.");
    if (!this.inspecting) {
      this.inspecting = event => { event.preventDefault(); this.endInspection(); };
      window.on("close", this.inspecting);
    }
    browser.present({ mode: "inspection" });
    Log.webView.info(`Browser.inspect page=${this.id}`);
  }

  private endInspection() {
    if (!this.inspecting) return;
    this.window.removeListener("close", this.inspecting);
    this.inspecting = undefined;
    if (this.browser instanceof WebBrowser) this.browser.hide();
  }

  async showPage(signal: AbortSignal, present: PresentHandoff) {
    while (this.phase === "operation" && this.isOpen && !signal.aborted) await this.settled(signal);
    signal.throwIfAborted();
    if (this.phase !== "idle" || !this.isOpen) throw new Error("The selected page is busy or unavailable.");
    if (!(this.browser instanceof WebBrowser)) throw new Error("The selected page can't be shown.");
    this.endInspection();
    this.phase = "preparingHandoff";
    this.lastActiveAt = Date.now();
    const { browser, window, contents } = { browser: this.browser, window: this.window, contents: this.contents };
    try {
      const hadInitScript = this.initSource !== undefined;
      this.initSource = undefined;
      try {
        await this.setEventRecording(true);
        if (hadInitScript) {
          await this.updateInitScripts();
          await this.waitForURL(undefined, AbortSignal.any([signal, AbortSignal.timeout(15_000)]), () => contents.reload());
        }
      } catch (error) { this.destroy(); throw error; }
      try {
        await this.targetUpdates(session => contents.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: false }, session));
      } catch (error) { this.destroy(); throw error; }
      signal.throwIfAborted();
      return { status: await new Promise<Interaction>((resolve, reject) => {
        let settled = false;
        let update: ReturnType<PresentHandoff> | undefined;
        const end = (status: Interaction) => {
          if (settled) return false;
          settled = true;
          cleanup();
          update?.(status);
          return true;
        };
        const finish = (status: Interaction) => { if (end(status)) resolve(status); };
        const generation = this.navigationGeneration;
        const shown = contents.getURL();
        const question = new AbortController();
        let asking = false;
        const closed = (event: Electron.Event) => {
          event.preventDefault();
          if (generation === this.navigationGeneration && contents.getURL() === shown) return finish("cancelled");
          if (asking) return;
          asking = true;
          void dialog.showMessageBox(window, { type: "question", title: "Ox Browser", message: "Are you done on this page?", buttons: ["Done", "Cancel"], defaultId: 0, cancelId: 1, signal: question.signal })
            .then(({ response }) => finish(response === 0 ? "completed" : "cancelled"), () => finish("cancelled"));
        };
        const destroyed = () => { if (end("cancelled")) reject(new Error("The selected page has closed.")); };
        const aborted = () => { if (end("cancelled")) reject(signal.reason); };
        const input = (event: Electron.Event, key: Electron.Input) => {
          if (key.type !== "keyDown") return;
          if (key.key === "Escape" || key.control && key.key === "Enter") {
            event.preventDefault();
            finish(key.key === "Escape" ? "cancelled" : "completed");
          }
        };
        const cleanup = () => {
          question.abort();
          signal.removeEventListener("abort", aborted);
          window.removeListener("close", closed);
          window.removeListener("closed", destroyed);
          contents.removeListener("before-input-event", input);
        };
        window.on("close", closed);
        window.on("closed", destroyed);
        contents.on("before-input-event", input);
        signal.addEventListener("abort", aborted, { once: true });
        this.phase = "handoff";
        browser.present({ mode: "handoff", finish });
        try { update = present(finish); }
        catch (error) { if (end("cancelled")) reject(error); }
      }) };
    } finally {
      this.phase = "preparingHandoff";
      this.lastActiveAt = Date.now();
      for (const popup of this.popups) if (!popup.isDestroyed()) popup.destroy();
      if (this.isOpen) {
        browser.hide();
        try {
          if (this.events.paused) {
            await this.targetUpdates(session => contents.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true }, session));
            await this.setEventRecording(false);
          }
        }
        catch { this.destroy(); }
      }
      this.phase = "idle";
    }
  }

  destroy() {
    for (const popup of this.popups) if (!popup.isDestroyed()) popup.destroy();
    if (this.isOpen) {
      this.events.close(this.currentOrigin());
      this.window.destroy();
    }
  }
}
