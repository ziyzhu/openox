import { validateAgainstSchema } from "@openox/protocol/manifest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import standardActions from "../../../../packages/agent/src/functions/service/standard-actions.json" with { type: "json" };
import type { Vault } from "../../Windows/Main/providers";
import { confined } from "../Storage/StorageRoot";
import type { WebSession } from "../../Windows/Shared/contracts";
import { SecretAttempt } from "../Credentials/SecretAttempt";
import type { SecretInputs, SecretScope } from "../Credentials/SecretInputs";
import { ActionDenied } from "./ActionPolicy";
import type { APIServices } from "./API/APIService";
import type { Repository } from "./Repository/Repository";
import { serviceDestination, type Permission } from "./Service";
import type { ServiceApproval } from "./ServiceApproval";
import type { ServiceNames } from "./ServicePreferences";
import type { BrowserSessionStore } from "./Web/BrowserSessionStore";
import { serviceSessions, WebAuthenticationError, websiteCredentialDestination, type ServiceAccess } from "./Web/ServiceAuthentication";
import { privateWebsiteSignIn } from "./Web/ServiceBrowserActionSession";
import type { ServiceBrowsers } from "./Web/ServiceBrowserSession";
import { frameService, matchesFrame } from "./Web/ServiceFrames";
import { WebConversationContract } from "./Web/WebConversationContract";

export type FrameActionDependencies = { repository: Repository; approval: ServiceApproval; names: ServiceNames; access: ServiceAccess; vault: Vault;
  secretInputs: SecretInputs; pages: BrowserSessionStore; browsers: ServiceBrowsers; apis: APIServices; log: (event: string, data?: object) => void };

export class FrameActions {
  constructor(private readonly context: FrameActionDependencies) {}

  async invoke(owner: string, id: string, actionID: string, input: Record<string, unknown>, frameId: string, selected: WebSession | undefined,
    attach: () => Promise<void>, attached: () => Promise<ReadonlySet<string>>, approve: Permission, signal: AbortSignal, scope?: SecretScope, owned = false) {
    const { repository, approval, names, access, vault, secretInputs, pages, browsers, apis, log } = this.context;
    const origin = repository.get(id);
    await repository.requireAccess(origin);
    const { manifest, path, view } = origin;
    if (view.kind !== "web" || !manifest || !path) throw new Error("Frame actions require a web service.");
    const definition = manifest.actions.find(action => action.id === actionID);
    if (!definition) throw new Error("The service does not declare this action");
    const probe = manifest.actions.find(action => action.id === "listSessions");
    if (selected) serviceSessions([selected], manifest.domain);
    const login = actionID === "login";
    const methods = Array.isArray(manifest.auth) ? manifest.auth : [];
    const loginSchema = standardActions.web.find(action => action.id === "login")!.inputSchema;
    const schema = login && methods.length ? { ...loginSchema, required: ["auth"] } :
      login ? { ...loginSchema, properties: { account: loginSchema.properties.account }, required: [] } : definition.inputSchema;
    const checked = validateAgainstSchema(schema, input, manifest.$defs);
    if (!checked.ok) {
      throw new Error(actionID === WebConversationContract.actionID ? WebConversationContract.invalidInput(manifest, checked.errors) : "Invalid action arguments. " + checked.errors.join(" "));
    }
    if (login && methods.length && !methods.some(method => isDeepStrictEqual(method, input.auth))) throw new Error("Choose one sign-in method advertised by this service.");
    const references = SecretAttempt.references(input);
    const account = login && input.account !== undefined;
    const destination = account ? websiteCredentialDestination(origin) : undefined;
    const ref = account ? SecretAttempt.references(input.account)[0] : undefined;
    if (account && (!destination || !scope || selected || methods.length && (input.auth as { type?: string })?.type !== "password" ||
      !ref || ref.field !== undefined || ref.$secret.startsWith("ox.input.") || !Object.hasOwn(input.account as object, "$secret") || references.length !== 1)) {
      throw new Error("Choose a saved account for this website’s password sign-in, or enter credentials in the live Browser.");
    }
    if (!account && references.length) throw new Error("This website action does not accept protected input references.");
    const page = pages.requireFramePage(owner, frameId);
    page.lastInvocation = { service: id, action: actionID };
    return page.withFrame(frameId, signal, async (frame, evaluate) => {
      if (!matchesFrame(frame.origin, manifest.domain)) throw new Error("The selected frame is outside this service’s domain.");
      await attach();
      const recorded = { input, session: selected, frameId };
      const description = definition.description ?? names.name(view);
      const approved = owned ? false : await approval.approveService(origin, actionID, approve, description, recorded);
      const script = await repository.exclusive(async () => {
        if (repository.current(id) !== origin) throw new Error("The service changed. Run the action again to review the current version.");
        return readFile(await confined(path, "actions.js"), "utf8");
      });
      const runtime = await readFile(join(__dirname, "service-runtime.js"), "utf8");
      const setup = runtime + "\nwindow.ox = window.__openOxCreateServiceRuntime(" + JSON.stringify(manifest.domain) + ");\n" + script;
      if (account && ref && scope && destination) {
        if (frame.parentId) throw new Error("Open the website’s sign-in page directly before using a saved account.");
        const address = serviceDestination(frame.url + (frame.urlFragment ?? ""), manifest.domain);
        if (address.origin !== destination) throw new Error("Use the saved account on " + destination + " or sign in manually on this website.");
        const lifetime = new AbortController();
        const active = AbortSignal.any([signal, apis.signal, lifetime.signal]);
        const keys = approval.keys(id, actionID);
        const check = () => {
          active.throwIfAborted();
          scope.check();
          if (repository.current(id) !== origin) throw new Error("The service changed. Review the current version before using a saved account.");
          if (approval.effective(keys) === "block") throw new ActionDenied("Website sign-in is blocked by your action permissions.");
        };
        let actionApproved = approved;
        const checkPolicy = () => {
          check();
          if (approval.effective(keys) === "ask" && !actionApproved) {
            throw new ActionDenied("Review the website sign-in’s current action permissions.");
          }
        };
        const authorize = async (operation: AbortSignal, prompt = true) => {
          operation.throwIfAborted();
          check();
          if (approval.effective(keys) === "ask" && !actionApproved) {
            if (!prompt) throw new ActionDenied("Review the website sign-in’s current action permissions.");
            actionApproved = await approval.approveService(origin, actionID,
              (title, detail, args) => approve(title, detail, args, operation), description, recorded);
          }
          await repository.requireAccess(origin);
          if (!(await attached()).has(id)) throw new Error("This service is no longer attached to the conversation.");
          const current = await page.requireFrame(frameId);
          if (current.origin !== frame.origin || current.url !== frame.url || current.urlFragment !== frame.urlFragment) throw new Error("The selected sign-in page changed.");
          operation.throwIfAborted();
          check();
        };
        await authorize(active);
        const secrets = new SecretAttempt(id, active, check, destination);
        let prepared: Promise<unknown> | undefined;
        const currentAccount = async (operation: AbortSignal) => {
          const value = secrets.retrieve(ref);
          const latest = await vault.serviceSecretField(ref.$secret, id, destination);
          await repository.requireAccess(origin);
          operation.throwIfAborted();
          check();
          if (!isDeepStrictEqual(value, latest)) throw new Error("The saved account changed during sign-in.");
          return value;
        };
        try {
          const expression = "(async () => {" + setup + "\n;return window.ox.callServiceAction(" + JSON.stringify(actionID) +
            "," + JSON.stringify(SecretAttempt.qualify(input, id)) + ");})()";
          const result = await privateWebsiteSignIn(owner, address, manifest.domain, browsers.partition(), expression, async (reference, operation) => {
            await authorize(operation);
            if (!secrets.hasReference(reference) || !isDeepStrictEqual(SecretAttempt.references(reference), [ref])) {
              throw new Error("This account was not passed to the sign-in action.");
            }
            prepared ??= secrets.prepare(input, [ref], scope.id, secretInputs, async key => {
              const account = (await vault.serviceSecrets(id, destination)).find(item => item.key === key && item.type === "account");
              if (!account) throw new Error("This saved account does not belong to the sign-in service.");
              const policy = await vault.secretPolicy(key, id, actionID);
              if (policy === "block") throw new ActionDenied("The user did not allow this action to use the secret.");
              if (policy === "ask" && await approve("Use saved website account", `Allow ${names.name(view)} to sign in with ${account.displayName}?`,
                { service: id, action: actionID, destination: address.origin }, operation, true) === "always") await vault.setSecretAccess(key, id, "allow");
              await authorize(operation);
              return vault.serviceSecretField(key, id, destination);
            }, check);
            await prepared;
            await authorize(operation);
            return currentAccount(operation);
          }, async (operation, prompt) => {
            await authorize(operation, prompt);
            if (prepared) await currentAccount(operation);
          }, checkPolicy, active);
          log("service.completed", { service: id, action: actionID });
          return result;
        } finally { lifetime.abort(); secrets.clear(); }
      }
      let verifiedRoute: string | undefined;
      if (definition.requireAuth || selected) {
        if (!probe || !manifest.actions.some(action => action.id === "login")) throw new WebAuthenticationError("This service has no standard session discovery.");
        await approval.approveService(origin, probe.id, approve, probe.description ?? "Confirm the website account", {});
        const sessions = serviceSessions(await evaluate(setup + '\n;window.ox.callServiceAction("listSessions",{})'), manifest.domain);
        if (!sessions.length || selected && !sessions.some(item => item.id === selected.id && item.url === selected.url && item.label === selected.label)) {
          throw new WebAuthenticationError("The selected website session is not available on this page.");
        }
        if (selected && sessions.length > 1) {
          const actual = new URL(String(await evaluate("location.href")));
          const expected = new URL(selected.url);
          const route = (url: URL) => url.pathname + url.search;
          if (actual.origin !== expected.origin || route(actual) !== route(expected) || sessions.filter(item => {
            const candidate = new URL(item.url);
            return candidate.origin === expected.origin && route(candidate) === route(expected);
          }).length !== 1) throw new WebAuthenticationError("The frame’s selected website account could not be verified. Open the intended session URL and select its fresh frame.");
          verifiedRoute = actual.origin + route(actual);
        }
        access.confirm(id);
      }
      signal.throwIfAborted();
      if (repository.current(id) !== origin) throw new Error("The service changed. Run the action again to review the current version.");
      if (!(await attached()).has(id)) throw new Error("This service is no longer attached to the conversation.");
      await repository.requireAccess(origin);
      if (!owned && (await approval.actionPolicy(id, actionID)).effective === "block") throw new Error("This action is blocked by your action permissions.");
      signal.throwIfAborted();
      const generation = page.navigationGeneration;
      const call = "window.ox.callServiceAction(" + JSON.stringify(actionID) + "," + JSON.stringify(input) + ")";
      const binding = verifiedRoute ? "if (location.origin + location.pathname + location.search !== " + JSON.stringify(verifiedRoute) +
        ") throw new Error('The website account changed before execution.');" : "";
      const action = (definition.requireAuth || selected ? "" : setup) + "\n;(() => {" + binding + "return " + call + ";})()";
      const result = await evaluate(action).catch(error => {
        if (login && generation !== page.navigationGeneration) return null;
        throw error;
      });
      if (actionID === "listSessions" && probe) serviceSessions(result, manifest.domain);
      const output = validateAgainstSchema(definition.outputSchema, result, manifest.$defs);
      if (!output.ok) throw new Error(actionID === WebConversationContract.actionID ? WebConversationContract.invalidOutput(manifest, output.errors) : "Invalid action result. " + output.errors.join(" "));
      if (JSON.stringify(result).length > 3_000_000) throw new Error("The service response exceeds the desktop display limit");
      log("service.completed", { service: id, action: actionID });
      if (!login) return result;
      const services = await attached();
      return page.loginResult(frameService(repository.origins(), services), id, signal);
    });
  }
}
