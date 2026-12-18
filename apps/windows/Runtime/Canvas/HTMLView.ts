import { dialog, type BrowserWindow } from "electron";
import type { Services } from "../Services/ServiceManager";
import type { WebSession } from "../../Windows/Shared/contracts";
import { CanvasServiceCatalog } from "./CanvasServiceCatalog";
import { preferenceDomain } from "../Services/ServicePreferences";
import { noFileTransfer } from "../Services/MCP/RemoteMCPAttachments";
import { isStandardAction } from "../Services/Web/ModelServiceContract";
import { WebConversationContract } from "../Services/Web/WebConversationContract";

export class HTMLView {
  constructor(private readonly services: Services, private readonly window: () => BrowserWindow | undefined, private readonly live: () => boolean, private readonly id: string) {}

  async call(name: string, args: unknown) {
    CanvasServiceCatalog.validate(name, args);
    const values = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const services = this.services.list();
    const shape = ({ id, kind, name, description, connected, url }: (typeof services)[number]) => ({
      domain: id.replace(/^device:/, "ios:"), kind: kind === "device" ? "ios" : kind, name, description, endpoint: url, attached: false,
      login: connected === true ? "signedIn" : connected === false ? "unknown" : "notRequired",
    });
    const matched = (domain: unknown) => {
      const id = String(domain ?? "").replace(/^ios:/, "device:");
      const matches = services.filter(item => item.id.endsWith(":" + id));
      return services.find(item => item.id === id) ?? (matches.length === 1 ? matches[0] : undefined);
    };
    if (name === "ox.service.list" || name === "ox.service.find") {
      const term = String(values.query ?? "").toLowerCase();
      const kind = values.kind === "ios" ? "device" : values.kind;
      return services.filter(service => (!kind || kind === service.kind) &&
        (!term || (service.name + " " + service.id + " " + service.description).toLowerCase().includes(term))).map(shape);
    }
    if (name === "ox.service.inspect") {
      const item = matched(values.domain);
      if (!item) throw new Error("Service unavailable");
      return { service: shape(item), actions: Object.fromEntries(item.actions.map(action => [action.id, { ...action, inputSchema: action.input }])),
        standardActions: [], secrets: [] };
    }
    const owner = this.window();
    if (!owner || owner.isDestroyed()) throw new Error("Open the canvas window to approve the action");
    const prompt = async (title: string, message: string, payload: unknown) => {
      const result = await dialog.showMessageBox(owner, { title, message, type: "question", buttons: ["Deny", "Allow"],
        defaultId: 0, cancelId: 0, detail: JSON.stringify(payload ?? {}).slice(0, 2000) });
      if (result.response !== 1 || !this.live()) throw new Error("Action denied");
    };
    if (name === "ox.service.validate") {
      const action = "ox.service.validate";
      const check = () => {
        if (!this.live()) throw new Error("Canvas capability expired");
        this.services.checkBuiltIn(action);
      };
      await this.services.approveBuiltIn(action, prompt, String(values.purpose), { domain: values.domain });
      return this.services.validateLocal(String(values.domain), check);
    }
    if (name === "ox.service.update" && typeof values.name === "string" &&
      ["endpoint", "transport", "faviconUrl"].every(field => !Object.hasOwn(values, field))) {
      const action = "ox.service.update";
      const service = this.services.resolveServiceUpdate(String(values.domain));
      await this.services.approveBuiltIn(action, prompt, String(values.purpose), { domain: values.domain, name: values.name });
      const summary = await this.services.serviceSummary(service, new Set());
      const renamed = await this.services.renameService(service, values.name, () => {
        if (!this.live()) throw new Error("Canvas capability expired");
        this.services.checkBuiltIn(action);
      });
      return { ...summary, ...renamed };
    }
    if (name === "ox.service.create" || name === "ox.service.update") {
      const expected = name === "ox.service.update" ? this.services.resolveServiceUpdate(String(values.domain)) : undefined;
      if (expected && (expected.view.kind !== "mcp" || !expected.userWritten)) throw new Error("Choose an existing Local MCP service.");
      const endpoint = this.services.mcpEndpoint(String(values.endpoint ?? expected?.view.url ?? "")).href;
      const transport = values.transport === "sse" || values.transport === "streamable-http" || values.transport === "auto" ? values.transport : undefined;
      const faviconUrl = typeof values.faviconUrl === "string" || values.faviconUrl === null ? values.faviconUrl : undefined;
      const check = () => {
        if (!this.live()) throw new Error("Canvas capability expired");
        this.services.checkBuiltIn(name);
      };
      await this.services.approveBuiltIn(name, prompt, String(values.purpose), { ...values, previousEndpoint: expected?.view.url, endpoint });
      const service = await this.services.addMCP({ endpoint, transport, faviconUrl, name: typeof values.name === "string" ? values.name : undefined, replace: expected?.view.id }, { expected, check });
      const summary = await this.services.serviceSummary(await this.services.availableService(service.id), new Set());
      return { ...summary, domain: preferenceDomain(service) };
    }
    if (name === "ox.service.delete") {
      const item = matched(values.domain);
      if (!item || !item.local && item.kind !== "mcp") throw new Error("Choose a Local service or an MCP connection.");
      const expected = this.services.get(item.id);
      await prompt(item.kind === "mcp" ? "Canvas requests MCP disconnection" : "Canvas requests service removal", item.name, values);
      return this.services.remove(item.id, { expected, disconnectRemoteMCP: true, check: () => {
        if (!this.live()) throw new Error("Canvas capability expired");
      } });
    }
    const actionName = String(values.name ?? "");
    const split = actionName.lastIndexOf(":");
    if (split < 1) throw new Error("Provide a fully qualified service action");
    const item = matched(actionName.slice(0, split));
    if (!item) throw new Error("Service unavailable");
    const action = actionName.slice(split + 1);
    if (isStandardAction(item.kind, action)) throw new Error("The service does not declare this action");
    if (values.frameId) throw new Error("Run this action from a supported live browser frame.");
    const route = { session: values.session as WebSession | undefined, pageUrl: typeof values.pageUrl === "string" ? values.pageUrl : undefined };
    if (item.kind !== "web" || action !== WebConversationContract.actionID || WebConversationContract.requiresApproval(values.input)) await prompt("Canvas requests a service", actionName, values.input);
    return this.services.call(item.id, action, values.input, item.kind === "mcp" ? async (title, detail, payload) => {
      if (detail === "Authorize this service in your browser.") await prompt(title, detail, payload);
    } : async () => {}, undefined, route, undefined, undefined, { ...noFileTransfer, owner: { kind: "canvas", id: this.id } });
  }
}
