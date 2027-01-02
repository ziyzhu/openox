import { resolveActionBaseURL, validateAgainstSchema } from "@openox/protocol/manifest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { WebSession } from "../../Windows/Shared/contracts";
import type { Repository } from "./Repository/Repository";
import { serviceDestination, webURL, type Permission, type ServiceOrigin, type WebRoute } from "./Service";
import type { ServiceApproval } from "./ServiceApproval";
import type { ServiceNames } from "./ServicePreferences";
import { resolvePublicURL } from "./Web/PublicWeb/WebFetchClient";
import { serviceSessions, WebAuthenticationError, type ServiceAccess } from "./Web/ServiceAuthentication";
import type { ServiceBrowsers } from "./Web/ServiceBrowserSession";

async function execute(contents: Electron.WebContents, code: string, attempts: number): Promise<unknown> {
  try { return await contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]); }
  catch (error) {
    if (attempts <= 1 || contents.isDestroyed() || !errorText(error).includes("was removed before script could run")) throw error;
    Log.service.info(`ServiceInvocation.execute page replaced attempts=${attempts - 1}`);
    await sleep(250);
    return execute(contents, code, attempts - 1);
  }
}

export class ServiceInvocation {
  constructor(private readonly repository: Repository, private readonly approval: ServiceApproval, private readonly names: ServiceNames,
    private readonly access: ServiceAccess, private readonly browsers: ServiceBrowsers, private readonly log: (event: string, data?: object) => void) {}

  async web(origin: ServiceOrigin, actionID: string, input: unknown, script: string | undefined, route: WebRoute | undefined, supportsSessions: boolean | undefined,
    approve: Permission, signal: AbortSignal | undefined, listSessions: () => Promise<unknown>) {
    const { view } = origin;
    const manifest = origin.manifest!;
    const id = view.id;
    const definition = manifest.actions.find(action => action.id === actionID)!;
    const target = route?.pageUrl ? await resolvePublicURL(serviceDestination(route.pageUrl, manifest.domain), { httpsOnly: true }) : resolveActionBaseURL(definition.baseUrl ?? manifest.baseUrl, input);
    const sessionAction = manifest.actions.find(item => item.id === "listSessions");
    let selectedSession: WebSession | undefined;
    if (actionID !== "listSessions" && sessionAction && (supportsSessions || definition.requireAuth)) {
      if (route?.session) [selectedSession] = serviceSessions([route.session], manifest.domain);
      else [selectedSession] = serviceSessions(await listSessions(), manifest.domain);
      if (definition.requireAuth && !selectedSession) {
        this.access.forget(id);
        throw new WebAuthenticationError("Sign in to this website in the service browser, then retry the action.");
      }
    } else if (actionID !== "listSessions" && definition.requireAuth && !this.access.has(id)) {
      throw new WebAuthenticationError("Confirm the service’s signed-in browser session before running this action.");
    }
    if (selectedSession && sessionAction) await this.approval.approveService(origin, "listSessions", approve, sessionAction.description ?? "Confirm the selected service session", {});
    if (this.repository.current(id) !== origin) throw new Error("The service changed. Run the action again to review the current version.");
    signal?.throwIfAborted();
    const runtime = await readFile(join(__dirname, "service-runtime.js"), "utf8");
    const { browser, loaded } = this.browsers.hidden(target, manifest.domain);
    const cancel = () => { if (!browser.isDestroyed()) browser.destroy(); };
    signal?.addEventListener("abort", cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timed = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The service action did not finish in 60 seconds")), 60000); });
      await Promise.race([loaded, timed]);
      const loadedURL = webURL(browser.webContents.getURL());
      if (loadedURL.origin !== target.origin) serviceDestination(loadedURL.href, manifest.domain);
      const code = runtime + "\nwindow.ox = window.__openOxCreateServiceRuntime(" + JSON.stringify(manifest.domain) + ");\n" +
        script;
      if (selectedSession && sessionAction) {
        const sessions = await Promise.race([execute(browser.webContents, code + '\n;window.ox.callServiceAction("listSessions",{})', 3), timed]);
        const valid = serviceSessions(sessions, manifest.domain).some(item => item.id === selectedSession!.id && item.url === selectedSession!.url && item.label === selectedSession!.label);
        if (!valid || browser.webContents.getURL() !== loadedURL.href) throw new WebAuthenticationError("The selected website session is no longer available.");
        this.access.confirm(id);
      }
      signal?.throwIfAborted();
      const invokeCode = (selectedSession ? "" : code) + "\n;window.ox.callServiceAction(" + JSON.stringify(actionID) + "," + JSON.stringify(input) + ")";
      const result: unknown = await Promise.race([execute(browser.webContents, invokeCode, selectedSession || definition.requireApproval ? 1 : 3), timed]);
      const output = result ?? null;
      if (actionID === "listSessions" && supportsSessions) serviceSessions(output, manifest.domain);
      if (JSON.stringify(output).length > 3_000_000) throw new Error("The service response exceeds the desktop display limit");
      const validation = validateAgainstSchema(definition.outputSchema, output, manifest.$defs);
      if (!validation.ok) throw new Error("Invalid action result. " + validation.errors.join(" "));
      this.log("service.completed", { service: id, action: actionID });
      return output;
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      cancel();
    }
  }
}
