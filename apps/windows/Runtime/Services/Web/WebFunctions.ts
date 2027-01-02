import { Log } from "../../../Diagnostics/Logging";
import type { OxFunctionHandler, OxFunctionHost, TransientAttachment } from "../../VM/OxFunctionBridge";
import type { Services } from "../ServiceManager";
import { browserFunctions, type BrowserFunction } from "./BrowserFunctionCatalog";
import { loadFailures } from "./ServiceWebKit";
import type { WebFetchClient, WebFetchInput } from "./PublicWeb/WebFetchClient";

type BrowserInput = Parameters<Services["browserOperation"]>[2];

export const WebExecutionLimits = {
  maxFetches: 8,
  maxTransientAttachments: 4,
  maxBytes: 20 * 1024 * 1024,
  maxSourceBytes: 10 * 1024 * 1024,
};

export function pageSource(url: URL, purpose: string) {
  return `const page = await ox.web.browser.newPage(${JSON.stringify({ purpose, url: url.href })});
await ox.web.browser.showPage({ purpose: ${JSON.stringify(purpose)}, pageId: page.pageId });
return page;`;
}

function failureMessage(failure: string) {
  const line = failure.split("\n", 1)[0]!;
  try { return String((JSON.parse(line) as { message?: unknown }).message ?? line); } catch { return line; }
}

export function pageFailureNote(failure: string, host: string) {
  const message = failureMessage(failure);
  if (/started a download/.test(message)) return `${host} started a download.`;
  if (/Use a public HTTPS URL/.test(message)) return `Couldn’t open ${host}. Only HTTPS websites can be opened.`;
  const [, name = "", code = ""] = /\b(ERR_[A-Z_]+) \((-\d+)\)/.exec(message) ?? [];
  if (["ERR_BLOCKED_BY_CLIENT", "ERR_NAME_NOT_RESOLVED", "ERR_UNEXPECTED"].includes(name)) return `Couldn’t open ${host}. It couldn’t be found, or it’s on a private network Ox can’t reach.`;
  if (name.startsWith("ERR_CERT_")) return `Couldn’t open ${host}. Its security certificate isn’t valid.`;
  const reason = loadFailures[Number(code)];
  return reason ? `Couldn’t open ${host}. ${reason}` : `Couldn’t open ${host}.`;
}

export class TransientAttachments {
  private items: TransientAttachment[] = [];

  get attachments(): readonly TransientAttachment[] { return this.items; }

  append(attachment: TransientAttachment) {
    if (this.items.length >= WebExecutionLimits.maxTransientAttachments) {
      throw new Error("Attachments: one JavaScript execution may attach at most four sources");
    }
    const total = this.items.reduce((sum, item) => sum + item.data.byteLength, attachment.data.byteLength);
    if (attachment.data.byteLength > WebExecutionLimits.maxSourceBytes || total > WebExecutionLimits.maxBytes) {
      throw new Error("Attachments: exceeded the attachment size limit (10 MiB per source, 20 MiB per execution)");
    }
    this.items.push(attachment);
    Log.agent.info(`Attachments.append kind=${attachment.kind} mimeType=${attachment.mimeType} bytes=${attachment.data.byteLength} count=${this.items.length}`);
  }
}

export function webFunctions(host: OxFunctionHost, web: WebFetchClient): Record<string, OxFunctionHandler> {
  const fetch: OxFunctionHandler = async (options, call) => {
    const input = options as WebFetchInput;
    await host.approveBuiltIn("ox.web.fetch", call, input.purpose, { url: input.url });
    return web.fetch(input, call.conversation + ":" + call.callID, call.signal);
  };
  const browser = (action: Exclude<BrowserFunction, "pdf" | "screenshot">): OxFunctionHandler => async (options, call) => {
    const input = options as BrowserInput;
    const approve = (title: string, detail: string, args?: unknown, signal?: AbortSignal, always?: boolean) => host.confirm(call, title, detail, args, signal, always);
    await host.approveBuiltIn("ox.web.browser." + action, call, input.purpose, input);
    return host.services.browserOperation(call.conversation, action, input, await host.attachedServices(call), approve, call.signal,
      finish => host.handoff(call, input.purpose, finish, input.pageId),
      (detail, form, save) => host.form(call, "Remember login", detail, form, save));
  };
  const actions = (Object.keys(browserFunctions) as BrowserFunction[])
    .filter((action): action is Exclude<BrowserFunction, "pdf" | "screenshot"> => action !== "pdf" && action !== "screenshot");
  return {
    "ox.web.fetch": fetch,
    ...Object.fromEntries(actions.map(action => ["ox.web.browser." + action, browser(action)])),
  };
}
