import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { resolveActionBaseURL } from "@openox/protocol/manifest";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { ServiceOrigin } from "./Service";
import type { ServiceBrowsers } from "./Web/ServiceBrowserSession";

type DebugSession = { origin: ServiceOrigin; browser: BrowserWindow; tail: Promise<unknown> };

const evaluationSeconds = 30;

function page(origin: ServiceOrigin) {
  const { manifest, view } = origin;
  if (view.kind !== "web" || !manifest) throw new Error("Page inspection is supported only for web services");
  return { domain: manifest.domain, target: resolveActionBaseURL(manifest.baseUrl, {}) };
}

export class ServiceDebug {
  private readonly sessions = new Map<string, DebugSession>();

  constructor(private readonly browsers: ServiceBrowsers, private readonly owns: (origin: ServiceOrigin) => boolean) {}

  async evaluate(origin: ServiceOrigin, script: string) {
    const { domain } = page(origin);
    const session = this.ready(origin) ?? await this.open(origin);
    const evaluation = session.tail.then(() => {
      if (session.browser.isDestroyed() || !this.owns(origin)) throw new Error("The service page is no longer available.");
      Log.service.info(`Service.debugEvaluate domain=${domain} bytes=${Buffer.byteLength(script)}`);
      return this.timed(session.browser, session.browser.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(async () => {\n${script}\n})()` }]));
    });
    session.tail = evaluation.catch(error => Log.service.error(`Service.debugEvaluate error domain=${domain} error=${errorText(error)}`));
    return await evaluation as unknown ?? null;
  }

  async reload(origin: ServiceOrigin) {
    const { browser } = await this.open(origin);
    return browser.webContents.getURL();
  }

  retire(id: string) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    if (session && !session.browser.isDestroyed()) session.browser.destroy();
  }

  private ready(origin: ServiceOrigin) {
    const session = this.sessions.get(origin.view.id);
    return session?.origin === origin && !session.browser.isDestroyed() ? session : undefined;
  }

  private async open(origin: ServiceOrigin) {
    const { domain, target } = page(origin);
    const { id } = origin.view;
    this.retire(id);
    const runtime = await readFile(join(__dirname, "service-runtime.js"), "utf8");
    const { browser, loaded } = this.browsers.hidden(target, domain);
    const session: DebugSession = { origin, browser, tail: Promise.resolve() };
    this.sessions.set(id, session);
    try {
      await this.timed(browser, loaded);
      await browser.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: `${runtime}\nwindow.ox = window.__openOxCreateServiceRuntime(${JSON.stringify(domain)});0` }]);
      return session;
    } catch (error) {
      if (this.sessions.get(id) === session) this.retire(id);
      throw error;
    }
  }

  private async timed<T>(browser: BrowserWindow, operation: Promise<T>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (!browser.isDestroyed()) browser.destroy();
          reject(new Error(`The service page did not answer in ${evaluationSeconds} seconds`));
        }, evaluationSeconds * 1000);
      })]);
    } finally { clearTimeout(timer); }
  }
}
