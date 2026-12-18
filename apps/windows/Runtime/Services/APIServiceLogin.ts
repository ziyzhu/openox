import type { APIAuth } from "@openox/protocol/manifest";
import { createHash, randomBytes } from "node:crypto";
import { app, BrowserWindow, dialog, session, shell } from "electron";
import { protectBrowserNavigation } from "./Web/BrowserNavigation";
import { publicURL, resolvePublicURL } from "./Web/PublicWeb/WebFetchClient";

type OAuth = Extract<APIAuth, { type: "oauth2" }>;
const systemCallbacks = new Map<string, (url: URL) => void>();

function callbackURL(address: string) {
  const url = new URL(address);
  if (/^(https?|wss?|ftp|file|data|javascript|blob|about|chrome(?:-[a-z]+)?|devtools|view-source|filesystem|ox-app|ox-file):$/.test(url.protocol) ||
    url.username || url.password || url.hash || url.search) throw new Error("The API service has an invalid callback address.");
  return url;
}

export function receiveAPIAccountCallback(input: string) {
  const url = URL.parse(input);
  if (url?.protocol !== "openox-windows:" || url.hostname !== "oauth") return false;
  const states = url.searchParams.getAll("state");
  if (states.length === 1) systemCallbacks.get(states[0]!)?.(url);
  return true;
}

export async function authorizeAPI(auth: OAuth, title: string, parent: BrowserWindow | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  const authorization = publicURL(new URL(auth.authorizationURL), { httpsOnly: true });
  const redirect = callbackURL(auth.redirectURI);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({ response_type: "code", client_id: auth.clientID, redirect_uri: auth.redirectURI,
    state, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  if (auth.scopes.length) query.set("scope", auth.scopes.join(" "));
  const destination = new URL(authorization);
  destination.search = query.toString();
  const result = Promise.withResolvers<string>();
  void result.promise.catch(() => {});
  const aborted = () => result.reject(signal.reason);
  const accept = (url: URL) => {
    const address = new URL(url.href);
    address.search = "";
    if (address.href !== redirect.href) return;
    const states = url.searchParams.getAll("state");
    if (states.length !== 1 || states[0] !== state) return;
    const code = url.searchParams.getAll("code");
    if (url.searchParams.has("error") || code.length !== 1 || !code[0] || code[0].length > 4096) {
      result.reject(new Error("The provider did not authorize this API account."));
    } else result.resolve(code[0]);
  };
  signal.addEventListener("abort", aborted, { once: true });
  try {
    if (process.platform === "win32" && app.isPackaged && redirect.protocol === "openox-windows:" &&
      redirect.hostname === "oauth" && app.isDefaultProtocolClient("openox-windows")) {
      await Promise.race([resolvePublicURL(destination, { httpsOnly: true }), result.promise]);
      signal.throwIfAborted();
      systemCallbacks.set(state, accept);
      const prompt = new AbortController();
      try {
        const options: Electron.MessageBoxOptions = { type: "info", title, message: "Finish connecting your account in your browser.",
          detail: authorization.origin, buttons: ["Cancel"], cancelId: 0, signal: prompt.signal };
        const cancelled = (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)).then(() => {
          if (!prompt.signal.aborted) result.reject(new Error("API account sign-in was canceled."));
        });
        void cancelled.catch(result.reject);
        void shell.openExternal(destination.href).catch(() => result.reject(new Error("The default browser could not be opened.")));
        const code = await result.promise;
        signal.throwIfAborted();
        return new URLSearchParams({ grant_type: "authorization_code", redirect_uri: auth.redirectURI, code, code_verifier: verifier });
      } finally { systemCallbacks.delete(state); prompt.abort(); }
    }
    const code = await openAccountWindow(title, destination, redirect, parent, accept, result);
    signal.throwIfAborted();
    return new URLSearchParams({ grant_type: "authorization_code", redirect_uri: auth.redirectURI, code, code_verifier: verifier });
  } finally { signal.removeEventListener("abort", aborted); }
}

async function openAccountWindow(title: string, destination: URL, redirect: URL, parent: BrowserWindow | undefined,
  accept: (url: URL) => void, result: PromiseWithResolvers<string>) {
  const partition = session.fromPartition("ox-api-oauth-" + randomBytes(16).toString("hex"));
  partition.setPermissionRequestHandler((_contents, _type, callback) => callback(false));
  partition.setPermissionCheckHandler(() => false);
  const browser = new BrowserWindow({ title, parent, width: 860, height: 760, minWidth: 420, minHeight: 480,
    autoHideMenuBar: true, show: false, webPreferences: { session: partition, sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, devTools: false, navigateOnDragDrop: false, disableDialogs: true } });
  browser.setMenu(null);
  browser.on("page-title-updated", event => event.preventDefault());
  const contents = browser.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  protectBrowserNavigation(contents);
  const closed = () => result.reject(new Error("API account sign-in was canceled."));
  const navigation = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    const url = URL.parse(event.url);
    if (url && url.protocol === redirect.protocol) {
      event.preventDefault();
      if (event.isMainFrame) accept(url);
      return;
    }
    try { publicURL(new URL(event.url), { httpsOnly: true }); }
    catch { event.preventDefault(); }
  };
  contents.on("will-frame-navigate", navigation);
  contents.on("will-redirect", navigation);
  contents.on("did-navigate", (_event, url) => {
    const origin = URL.parse(url)?.origin;
    if (origin && origin !== "null") browser.setTitle(title + " · " + origin);
  });
  browser.on("closed", closed);
  try {
    browser.show();
    void contents.loadURL(destination.href).catch(() => result.reject(new Error("The API sign-in page could not be opened.")));
    return await result.promise;
  } finally {
    browser.removeListener("closed", closed);
    if (!browser.isDestroyed()) browser.destroy();
    void partition.clearStorageData().catch(() => {});
  }
}
