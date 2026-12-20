import { Actions } from "../VM/Actions";
import type { ActionPolicy, ActionPolicyEntry, ActionPolicySelection, Service } from "../../Windows/Shared/contracts";
import { ActionDenied, ActionPolicies } from "./ActionPolicy";
import type { Repository } from "./Repository/Repository";
import type { Permission, ServiceOrigin } from "./Service";
import type { ServiceNames } from "./ServicePreferences";
import { exposedActions } from "./Web/ModelServiceContract";

export type PolicyKeys = { source?: string; action?: string; fallback: ActionPolicy };

const siteDisclosure = "Browser can read and act on this site, including logged-in data, and share it with the model. Allow trusts it for this conversation.";

function builtInSource(action: string) {
  return action.startsWith("ox.service.attach:") ? action.slice("ox.service.attach:".length) : "ox";
}

export class ServiceApproval {
  private readonly policies: ActionPolicies;

  constructor(path: string, private readonly repository: Repository, private readonly names: ServiceNames) {
    this.policies = new ActionPolicies(path);
  }

  open() { return this.policies.open(); }

  keys(id?: string, action?: string): PolicyKeys {
    if (action && !id) throw new Error("Choose a service for this action.");
    const origin = id ? this.repository.get(id) : undefined;
    const namespace = id?.replace(/^device:/, "ios:");
    const source = namespace?.replace(/^(?:web|api|mcp):/, "");
    const fallback = origin?.view.kind === "mcp" || origin?.view.kind === "device" || origin?.userWritten ||
      (action && origin?.view.actions.some(item => item.id === action && item.approval === "Always ask")) ? "ask" : "allow";
    return { source, action: action ? namespace + ":" + action : undefined, fallback: fallback as ActionPolicy };
  }

  effective(keys: PolicyKeys) {
    return this.policies.get(keys.source, keys.action, keys.fallback).effective;
  }

  policy(source: string, action: string, fallback: ActionPolicy) {
    return this.policies.get(source, action, fallback).effective;
  }

  async actionPolicy(id?: string, action?: string, value?: ActionPolicy | "inherit") {
    const keys = this.keys(id, action);
    if (value) await this.policies.set(keys.source, keys.action, value);
    return this.policies.get(keys.source, keys.action, id && action ? keys.fallback : "ask");
  }

  private selection(source?: string, action?: string, fallback?: ActionPolicy): ActionPolicySelection {
    const { defaultPolicy, sources } = this.policies.current;
    const { selected, effective } = this.policies.get(source, action, fallback);
    const general = source && Object.hasOwn(sources, source) ? sources[source] : defaultPolicy;
    const inherited = action ? general && general !== "allow" ? general : fallback : source ? defaultPolicy : undefined;
    return { selected, inherited, resolved: action || selected !== "inherit" ? effective : inherited };
  }

  selections(services: Service[]) {
    return { all: this.selection(), builtIn: this.selection("ox"),
      services: services.map(({ id, name, icon }) => ({ id, name, icon, ...this.selection(this.keys(id).source) })) };
  }

  serviceEntries(id: string, discovered: Service["actions"] = []) {
    const { view } = this.repository.get(id);
    const actions = [...exposedActions(view.kind, view.actions), ...discovered].map((action): ActionPolicyEntry => {
      const { source, action: key, fallback } = this.keys(id, action.id);
      return { id: action.id, label: action.label ?? action.id, description: action.description, ...this.selection(source, key, fallback) };
    });
    return { all: this.selection(this.keys(id).source), actions };
  }

  builtInEntries() {
    const sites = Object.keys(this.policies.current.actions).filter(action => action.startsWith("ox.web.browser:")).sort();
    return { all: this.selection("ox"), actions: [...Actions.builtIn, ...sites].map((action): ActionPolicyEntry => ({ id: action, label: Actions.label(action) ?? action,
      ...this.selection("ox", action, action.startsWith("ox.web.browser:") ? "ask" : Actions.defaultPolicy(action)) })) };
  }

  builtInPolicy(action?: string) {
    const { selected, effective } = this.policies.get("ox", action, action ? Actions.defaultPolicy(action) : "ask");
    return { selected, effective };
  }

  async setBuiltIn(action: string | undefined, value: ActionPolicy | "inherit") {
    if (action && !Actions.label(action)) throw new Error("Choose a built-in action.");
    await this.policies.set("ox", action, value);
  }

  clearMCP(id: string) { return this.policies.clearMCP(id); }

  async approveBuiltIn(action: string, approve: Permission, purpose: string, args?: unknown) {
    const fallback = Actions.defaultPolicy(action);
    const policy = this.policies.get(builtInSource(action), action, fallback).effective;
    this.checkBuiltIn(action);
    if (policy === "ask" && await approve(action, purpose, args, undefined, true) === "always") await this.policies.set(builtInSource(action), action, "allow");
    this.checkBuiltIn(action);
  }

  get configuration() { return this.policies.current; }

  builtIn(action: string) {
    const policy = this.policies.get(builtInSource(action), action, Actions.defaultPolicy(action));
    return { defaultPolicy: this.configuration.defaultPolicy ?? null, resolved: { action, source: builtInSource(action), policy: policy.effective, selected: policy.selected } };
  }

  checkBuiltIn(action: string) {
    if (this.policies.get(builtInSource(action), action, "allow").effective === "block") throw new ActionDenied("This action is blocked by your action permissions.");
  }

  async approveService(origin: ServiceOrigin, action: string, approve: Permission, description: string, args: unknown) {
    const permission = await this.actionPolicy(origin.view.id, action);
    if (permission.effective === "block") throw new Error("This action is blocked by your action permissions.");
    if (permission.effective === "ask" && await approve(this.names.name(origin.view), description, args, undefined, true) === "always") {
      await this.actionPolicy(origin.view.id, action, "allow");
    }
    if ((await this.actionPolicy(origin.view.id, action)).effective === "block") throw new Error("This action is blocked by your action permissions.");
    return permission.effective === "ask";
  }

  sitePermission(purpose: string, approve: Permission) {
    return async (site: string, trusted: boolean) => {
      const name = "ox.web.browser:" + site;
      const policy = () => this.policy("ox", name, "ask");
      if (policy() === "block") throw new ActionDenied("This site's browser access is blocked by your Action Permissions.");
      if (policy() === "ask" && !trusted && await approve("Browser access to " + site, [purpose, siteDisclosure].filter(Boolean).join("\n"), { site }, undefined, true) === "always") {
        await this.policies.set("ox", name, "allow");
      }
      if (policy() === "block") throw new ActionDenied("This site's browser access is blocked by your Action Permissions.");
    };
  }
}
