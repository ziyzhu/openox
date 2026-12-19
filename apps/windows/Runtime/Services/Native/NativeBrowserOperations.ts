import type { LoginCredential } from "../Web/LoginCapture";
import { Log } from "../../../Diagnostics/Logging";
import { importName } from "../../Profile/ProfileRepository+Files";
import type { OxFunctionHandler, OxFunctionHost } from "../../VM/OxFunctionBridge";
import { profileRequired } from "../../VM/OxFunctionError";
import type { Permission } from "../Service";
import type { ServiceApproval } from "../ServiceApproval";
import type { BrowserEventName, NetworkContent } from "../Web/BrowserEventLog";
import type { BrowserFunction } from "../Web/BrowserFunctionCatalog";
import type { FrameService, PresentHandoff } from "../Web/BrowserSession";
import type { BrowserSessionStore } from "../Web/BrowserSessionStore";
import { inspectBrowserPDF } from "../Web/PublicWeb/WebFetchClient";

type ExportInput = { pageId: string; purpose: string; filename?: string };
export type BrowserOperationInput = { purpose: string; pageId?: string; frameId?: string;
  url?: string; selector?: string; script?: string; fromOrigin?: boolean; timeoutMs?: number; networkContent?: NetworkContent;
  domains?: string[]; after?: string; event?: BrowserEventName; limit?: number; id?: string; mode?: "raw" | "shape" };

export class NativeBrowserOperations {
  constructor(private readonly pages: BrowserSessionStore, private readonly approval: ServiceApproval,
    private readonly frames: (attached: ReadonlySet<string>) => FrameService, private readonly log: (event: string, data?: object) => void) {}

  async export(owner: string, action: "pdf" | "screenshot", pageId: string, purpose: string, approve: Permission, signal: AbortSignal) {
    const page = this.pages.requirePage(owner, pageId);
    const authorize = this.approval.sitePermission(purpose, approve);
    const { sites, ...result } = await page.exportPage(action, authorize, signal);
    this.log("browser.export", { action, bytes: result.data.byteLength });
    return { ...result, verifyAccess: async (named: boolean) => {
      for (const site of sites) await authorize(site, true);
      for (const name of ["ox.web.browser." + action, ...(named ? ["ox.fs.write"] : [])]) {
        if (this.approval.policy("ox", name, "allow") === "block") throw new Error("This action is blocked by your action permissions.");
      }
    } };
  }

  async operation(owner: string, action: Exclude<BrowserFunction, "pdf" | "screenshot">, input: BrowserOperationInput,
    attached: ReadonlySet<string>, approve: Permission, signal: AbortSignal, present: PresentHandoff, remember: RememberLogin) {
    signal.throwIfAborted();
    const pages = this.pages;
    const navigate = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
    const describe = this.frames(attached);
    if (action === "newPage") return pages.open(owner, input.url!, navigate, input.networkContent);
    if (action === "pages") return pages.list(owner);
    if (action === "close") return pages.close(owner, input.pageId!);
    if (action === "snapshot" || action === "evaluate") {
      const page = pages.requireFramePage(owner, input.frameId!);
      const authorize = this.approval.sitePermission(input.purpose, approve);
      return action === "snapshot" ? page.snapshot(input.frameId!, input.selector, describe, authorize, signal) :
        page.executeScript(input.frameId!, input.script!, authorize, signal);
    }
    const page = pages.requirePage(owner, input.pageId!);
    const authorize = this.approval.sitePermission(input.purpose, approve);
    switch (action) {
    case "frames": return page.run(signal, () => page.frames(describe));
    case "goto": return page.goto(input.url!, navigate);
    case "reload": return page.reload(input.fromOrigin ?? false, navigate);
    case "goBack": case "goForward": return page.history(action, navigate);
    case "waitForURL": return page.run(signal, () => page.waitForURL(input.url, AbortSignal.any([signal, AbortSignal.timeout(input.timeoutMs ?? 15000)])));
    case "addInitScript": return page.addInitScript(input.script!, input.domains!, authorize, navigate);
    case "events": return page.readEvents(input, authorize, signal);
    case "waitForEvent": return page.waitForEvent(input.event!, input.timeoutMs ?? 15000, authorize, signal);
    case "readEventBody": return page.readEventBody(input.id!, input.mode ?? "raw", authorize, signal);
    case "showPage": {
      const service = page.lastInvocation?.action === "login" ? page.lastInvocation.service : undefined;
      const capture = service ? page.captureLogin() : undefined;
      try {
        const outcome = await page.showPage(signal, finish => {
          this.log("browser.handoffVisible", { pageId: page.id });
          return present(finish);
        });
        if (service && capture && outcome.status === "completed") await remember(service, capture.credential());
        return outcome;
      } finally { capture?.discard(); }
    }
    }
  }
}

export type RememberLogin = (service: string, captured: LoginCredential | undefined) => Promise<void>;

function exportFilename(value: string, extension: string) {
  const name = value.trim().normalize("NFC");
  if (!name || name.startsWith(".") || name.endsWith(".") || /[<>:"/\\|?*\u0000-\u001f]/u.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) throw new Error("Choose a valid file basename.");
  const filename = name.toLowerCase().endsWith(extension) ? name : name + extension;
  if (Buffer.byteLength(filename) > 225) throw new Error("The browser export filename is too long.");
  return filename;
}

export function browserExportFunctions(host: OxFunctionHost): Record<string, OxFunctionHandler> {
  const exporter = (action: "pdf" | "screenshot"): OxFunctionHandler => async (options, call) => {
    const input = options as ExportInput;
    if (call.temporary && input.filename !== undefined) throw profileRequired("ox.web.browser." + action);
    const filename = input.filename === undefined ? null : exportFilename(input.filename, action === "pdf" ? ".pdf" : ".png");
    const approve = (title: string, detail: string, args?: unknown, signal?: AbortSignal, always?: boolean) => host.confirm(call, title, detail, args, signal, always);
    await host.approveBuiltIn("ox.web.browser." + action, call, input.purpose, input);
    if (filename) await host.approveBuiltIn("ox.fs.write", call, input.purpose, { filename });
    const exported = await host.services.browserExport(call.conversation, action, input.pageId, input.purpose, approve, call.signal);
    const { contentType, data, url } = exported;
    let metadata: Record<string, number>;
    let attachment: Parameters<typeof call.appendTransientAttachment>[0] | undefined;
    if (contentType === "application/pdf") {
      const pdf = await inspectBrowserPDF(data, url, { maxBytes: 55_000, maxPages: filename ? 0 : 30 }, call.signal);
      metadata = { pages: pdf.pages };
      if (!filename && pdf.text) {
        const text = "Extracted text from Browser Page.pdf (" + pdf.pages + " pages). Use a named Profile file to keep the original PDF.\n\n" +
          pdf.text + (pdf.truncated ? "\n\n[PDF text truncated]" : "");
        attachment = { kind: "text", mimeType: "text/plain", displayName: "Browser Page.pdf", data: Buffer.from(text) };
      }
    } else {
      metadata = { width: exported.width, height: exported.height };
      if (!filename) attachment = { kind: "image", mimeType: contentType, displayName: "Browser Page.png", data };
    }
    await exported.verifyAccess(!!filename);
    call.signal.throwIfAborted();
    if (attachment) call.appendTransientAttachment(attachment);
    let file: string | null = null;
    if (filename) {
      const folder = `conversations/${call.reference.conversationID}/`;
      file = await importName(filename, async name => !(await call.profile.command<{ file?: unknown }>({ action: "fileStat", path: folder + name, byPath: true })).file);
      call.signal.throwIfAborted();
      await call.profile.writeFile(data, folder + file);
      Log.session.info(`Conversation.importBrowserExport filename=${file} bytes=${data.byteLength}`);
    }
    Log.agent.info(`NativeBrowser.export action=${action} bytes=${data.byteLength} attached=${!!attachment} file=${!!file}`);
    return { ...metadata, url, contentType, bytes: data.byteLength, attached: !!file || !!attachment, file };
  };
  return { "ox.web.browser.pdf": exporter("pdf"), "ox.web.browser.screenshot": exporter("screenshot") };
}
