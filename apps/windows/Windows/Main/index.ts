import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, Notification, protocol, screen, shell, Tray, type Rectangle } from "electron";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DesktopHost } from "./desktop";
import { applicationModelID } from "./workspace";
import { registry } from "../Shared/system";
import { SmokeFixtures } from "./smoke-fixtures";
import { DurableRuntime } from "../../Runtime/Durable/DurableRuntime";
import { receiveAPIAccountCallback } from "../../Runtime/Services/APIServiceLogin";
import type { AppEvent, Call, CallResult, Calls } from "../Shared/contracts";
import { IPCInputError, validateCall } from "./ipc-validation";
import { LogFile } from "../../Diagnostics/LogFile";
import { PerfMonitor } from "../../Diagnostics/PerfMonitor";
import { Log, errorText } from "../../Diagnostics/Logging";

protocol.registerSchemesAsPrivileged([
  { scheme: "ox-app", privileges: { secure: true, standard: true, supportFetchAPI: true, codeCache: true } },
  { scheme: "ox-file", privileges: { secure: true, standard: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const smoke = process.argv.includes("--smoke-fixture") && !app.isPackaged;
const smokeData = smoke ? process.argv.find(argument => argument.startsWith("--profile-data="))?.slice(15) : undefined;
const isolatedData = !app.isPackaged && !smoke ? process.argv.find(argument => argument.startsWith("--isolated-data="))?.slice(16) : undefined;
if (smokeData) app.setPath("userData", smokeData);
if (isolatedData) app.setPath("userData", isolatedData);
if (smoke) { SmokeFixtures.routeNetwork(app.getPath("userData")); SmokeFixtures.holdDesktopWindows(); }
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.setAppUserModelId(applicationModelID);
app.setName("Ox");
process.on("uncaughtException", error => {
  Log.app.error(`App.uncaughtException error=${error.stack ?? errorText(error)}`);
  if (!app.isReady() || !win) stopWithError();
});
const quitRequest = "--quit";
const icon = join(__dirname, "desktop.ico");
const placementFile = join(app.getPath("userData"), "window.json");

let win: BrowserWindow | undefined;
let host: DesktopHost | undefined;
let tray: Tray | undefined;
let quitting = false;
let recoveredAt = 0;
let ready = false;
const pending: AppEvent[] = [];
const page = "ox-app://desktop/index.html";
const windowsFrame = process.platform === "win32";
const themes = ["system", "light", "dark"] as const;
const titleBar = () => nativeTheme.shouldUseDarkColors ? { color: "#161816", symbolColor: "#959c96", height: 36 } : { color: "#f0f0ea", symbolColor: "#686e69", height: 36 };
const paintFrame = () => {
  if (!win || win.isDestroyed()) return;
  win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? "#131513" : "#f4f4ef");
  if (windowsFrame) win.setTitleBarOverlay(titleBar());
};
nativeTheme.on("updated", paintFrame);
const send = (event: AppEvent) => {
  if (!win || win.isDestroyed() || !ready) {
    if ((event.type === "share" || event.type === "import" || event.type === "notice" && event.error) && pending.length < 12) pending.push(event);
    return;
  }
  win.webContents.send("ox:event", event);
};

function stopWithError() {
  quitting = true;
  LogFile.shared.synchronize();
  dialog.showErrorBox("OpenOx stopped working", "Open it again to continue. Your conversations are saved on this PC.");
  app.exit(1);
}

type Placement = { bounds: Rectangle; maximized: boolean; explainedTray?: boolean };
let explainedTray = false;

function explainTray() {
  if (explainedTray || !Notification.isSupported()) return;
  explainedTray = true;
  new Notification({ title: "OpenOx is still running", body: "Conversations and schedules continue in the background. To stop OpenOx, right-click its icon near the clock and choose Quit OpenOx.", icon }).show();
}

function savedPlacement(): Placement | undefined {
  try {
    const value = JSON.parse(readFileSync(placementFile, "utf8")) as Placement;
    explainedTray = !!value.explainedTray;
    const { workArea } = screen.getDisplayMatching(value.bounds);
    const width = Math.min(value.bounds.width, workArea.width), height = Math.min(value.bounds.height, workArea.height);
    const { x, y } = value.bounds;
    const reachable = x + width > workArea.x + 80 && x < workArea.x + workArea.width - 80 && y >= workArea.y && y < workArea.y + workArea.height - 80;
    return [x, y, width, height].every(Number.isInteger) && reachable ? { ...value, bounds: { x, y, width, height } } : undefined;
  } catch { return undefined; }
}

function savePlacement(window: BrowserWindow) {
  try { writeFileSync(placementFile, JSON.stringify({ bounds: window.getNormalBounds(), maximized: window.isMaximized(), explainedTray } satisfies Placement)); }
  catch (error) { Log.app.warning(`App.savePlacement failed error=${errorText(error)}`); }
}

function show() {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  ready = false;
  const placement = smoke ? undefined : savedPlacement();
  const window = new BrowserWindow({
    width: 1080, height: 800, ...placement?.bounds, minWidth: 375, minHeight: 500, show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#131513" : "#f4f4ef", autoHideMenuBar: true,
    ...windowsFrame ? { titleBarStyle: "hidden" as const, titleBarOverlay: titleBar() } : {},
    title: "OpenOx", icon,
    webPreferences: { preload: join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, backgroundThrottling: !smoke },
  });
  win = window;
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = typeof details.requestingUrl === "string" ? details.requestingUrl : "";
    callback(contents === window.webContents && permission === "media" && origin.startsWith("ox-app://desktop/") &&
      details.isMainFrame === true && "mediaTypes" in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === "video");
  });
  window.webContents.on("did-finish-load", () => {
    ready = true;
    if (placement?.maximized && !window.isVisible()) window.maximize();
    window.show();
  });
  window.webContents.on("render-process-gone", (_event, { reason, exitCode }) => {
    Log.app.error(`App.window lost reason=${reason} exitCode=${exitCode}`);
    if (quitting || window.isDestroyed()) return;
    if (Date.now() - recoveredAt < 10_000) { stopWithError(); return; }
    recoveredAt = Date.now();
    ready = false;
    window.webContents.reload();
  });
  window.on("close", event => {
    const hiding = !quitting && !smoke && process.platform === "win32" && !!tray;
    if (hiding) explainTray();
    if (!smoke) savePlacement(window);
    if (!hiding) return;
    event.preventDefault();
    window.hide();
  });
  window.on("closed", () => { if (win === window) win = undefined; ready = false; });
  void window.loadURL(page);
}

if (!app.requestSingleInstanceLock() || process.argv.includes(quitRequest)) app.quit();
else {
  app.on("second-instance", (_event, argv) => {
    if (argv.includes(quitRequest)) { app.quit(); return; }
    show();
    for (const argument of argv.slice(1).filter(item => !item.startsWith("-") && item !== __dirname)) {
      if (!receiveAPIAccountCallback(argument)) void host?.share(argument).catch(error => Log.app.warning(`App.share failed error=${errorText(error)}`));
    }
  });
  app.on("activate", show);
  app.on("window-all-closed", () => { if (process.platform !== "win32" || !tray) app.quit(); });
  app.on("before-quit", event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void host?.close().finally(() => app.quit());
    if (!host) app.quit();
  });

  async function ownsRegistrations() {
    if (existsSync(join(dirname(process.execPath), "Uninstall OpenOx.exe"))) return true;
    const { stdout } = await promisify(execFile)(registry, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OpenOx", "/v", "InstallLocation"], { windowsHide: true })
      .catch(() => ({ stdout: "" }));
    const location = /InstallLocation\s+REG_\w+\s+(.+)/.exec(stdout)?.[1]?.trim();
    return !location || !existsSync(join(location, "OpenOx.exe"));
  }

  DurableRuntime.bundle = join(__dirname, "PiDurable.bundle");
  void app.whenReady().then(async () => {
    if (quitting) return;
    Menu.setApplicationMenu(null);
    if (process.platform === "win32" && !smoke && app.isPackaged) {
      const toastActivator = "{3D3E3524-569E-47DB-AE88-C3C1D4AD9349}";
      app.setToastActivatorCLSID(toastActivator);
      void ownsRegistrations().then(async owns => {
        if (!owns) { Log.app.info("App.registrations skipped reason=installedCopy"); return; }
        app.setAsDefaultProtocolClient("openox-windows");
        const shortcut = join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "OpenOx.lnk");
        await mkdir(dirname(shortcut), { recursive: true });
        shell.writeShortcutLink(shortcut, "create", { target: process.execPath, description: "OpenOx for Windows", appUserModelId: applicationModelID, toastActivatorClsid: toastActivator,
          icon, iconIndex: 0, cwd: dirname(process.execPath) });
      }).catch(error => console.warn("OpenOx Windows shortcut:", error));
    }
    const data = app.getPath("userData");
    const profiles = smoke || isolatedData ? join(data, "Profiles") : join(app.getPath("documents"), "OpenOx", "Profiles");
    host = new DesktopHost(data, profiles, () => win, send, smoke);
    PerfMonitor.shared.start("windows", "desktop");
    protocol.handle("ox-app", request => {
      const url = new URL(request.url);
      if (url.hostname !== "desktop" || !/^\/(?:index\.html|browser\.(?:html|js|css)|renderer\.(?:js|css)|temporary(?:-checked)?\.svg|chunks\/[A-Za-z0-9_.-]+\.js|pdfjs\/pdf(?:\.worker)?\.mjs|pdfjs\/(?:cmaps|standard_fonts|wasm)\/[A-Za-z0-9_.-]+|fonts\/[A-Za-z0-9_-]+\.woff2)$/.test(url.pathname)) return new Response("Not found", { status: 404 });
      return net.fetch(pathToFileURL(join(__dirname, url.pathname.slice(1))).href);
    });
    protocol.handle("ox-file", request => host!.asset(request.url));
    const open = () => {
      const opening = host!.open();
      opening.catch(error => console.error("OpenOx startup:", error));
      return opening;
    };
    let opening = open();
    ipcMain.handle("ox:call", async (event, name: unknown, input: unknown): Promise<CallResult> => {
      if (event.sender !== win?.webContents || !event.senderFrame || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== page) {
        return { ok: false, error: { code: "denied", message: "Desktop request denied" } };
      }
      try {
        validateCall(name, input);
        await (opening = opening.catch(open));
        const value = await host!.call(name, input as Calls[Call][0]);
        if (name === "snapshot") setTimeout(() => pending.splice(0).forEach(send), 125);
        return { ok: true, value };
      } catch (error) {
        Log.app.warning(`App.call failed name=${typeof name === "string" ? name : "invalid"} invalidInput=${error instanceof IPCInputError} error=${errorText(error)}`);
        return { ok: false, error: { code: error instanceof IPCInputError ? "invalidInput" : "failed", message: errorText(error) } };
      }
    });
    ipcMain.on("ox:window-theme", (event, theme: unknown) => {
      if (event.sender !== win?.webContents || event.senderFrame?.url !== page || !themes.includes(theme as typeof themes[number])) return;
      if (nativeTheme.themeSource !== theme) nativeTheme.themeSource = theme as typeof themes[number];
      paintFrame();
    });
    if (process.platform === "win32" && !smoke) {
      try {
        tray = new Tray(icon);
        tray.setToolTip("OpenOx");
        tray.setContextMenu(Menu.buildFromTemplate([{ label: "Open", click: show }, { label: "Quit OpenOx", click: () => app.quit() }]));
        tray.on("click", show);
      } catch (error) { console.warn("OpenOx tray:", error); }
    }
    show();
    if (!smoke) {
      const firstArgument = app.isPackaged ? 1 : 2;
      const launchArguments = process.argv.slice(firstArgument).filter(item => !item.startsWith("-"));
      void opening.then(() => {
        for (const argument of launchArguments) void host!.share(argument).catch(error => Log.app.warning(`App.share failed error=${errorText(error)}`));
      }, () => undefined);
    }
  });
}
