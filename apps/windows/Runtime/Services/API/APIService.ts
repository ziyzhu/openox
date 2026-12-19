import { validateAgainstSchema, type ServiceManifest } from "@openox/protocol/manifest";
import type { InstallerTarget } from "@openox/protocol/installer";
import type { BrowserWindow } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import standardActions from "../../../../../packages/agent/src/functions/service/standard-actions.json" with { type: "json" };
import { sandbox } from "../../VM/VirtualMachine";
import type { Vault } from "../../../Windows/Main/providers";
import type { UserForm } from "../../../Windows/Shared/contracts";
import { redactSecrets, SecretAttempt } from "../../Credentials/SecretAttempt";
import type { SecretInputReference, SecretInputs, SecretScope } from "../../Credentials/SecretInputs";
import { ActionDenied } from "../ActionPolicy";
import { authorizeAPI } from "../APIServiceLogin";
import type { Repository } from "../Repository/Repository";
import { credentialKey, type CredentialForm, type Permission, type ServiceCaller, type ServiceOrigin } from "../Service";
import type { ServiceApproval } from "../ServiceApproval";
import type { ServiceNames } from "../ServicePreferences";
import { publicURL, streamPublic } from "../Web/PublicWeb/WebFetchClient";
import { APIAuthorizationRequired, APIServiceAuthorization, type OAuthAccess } from "./APIServiceAuth";

const installerRuntime = readFileSync(join(__dirname, "installer-runtime.js"), "utf8");

function installerCommand(script: string, target: InstallerTarget, action?: string, args?: unknown) {
  const service = JSON.stringify({ kind: target.kind, actions: target.actions.map(({ id }) => ({ id })) });
  return `
    ${installerRuntime}
    const installed = OpenOxInstaller.registerInstaller(${JSON.stringify(script)}, ${service}${action === undefined ? "" : ", input => tools.request(input)"});
    if (installed.errors) throw new Error(installed.errors.join(" "));
    ${action === undefined ? "return true;" : `return await installed.handlers.get(${JSON.stringify(action)})(${JSON.stringify(args)});`}
  `;
}

export async function validateInstaller(script: string, target: InstallerTarget) {
  if (Buffer.byteLength(script) > 1_000_000) throw new Error("Installer is too large");
  const vm = sandbox({ timeoutMs: 2500 });
  try {
    const result = await vm.execute(installerCommand(script, target));
    if (!result.ok) throw new Error(result.error.message);
  } finally { await vm.close(); }
}

const blockedHeaders = /^(authorization|proxy-authorization|cookie|set-cookie|host|content-type|content-length|transfer-encoding|connection|keep-alive|te|trailer|upgrade|proxy-connection|accept-encoding|www-authenticate|proxy-authenticate)$/i;
export function requireAPIAuthHeader(auth: ServiceManifest["auth"]) {
  if (auth && !Array.isArray(auth) && auth.type === "apiKey" && auth.in === "header" &&
    auth.name.toLowerCase() !== "authorization" && blockedHeaders.test(auth.name)) {
    throw new Error("The service’s API key header is reserved for HTTP transport.");
  }
}
type Request = { path?: string; method?: string; query?: Record<string, unknown>; headers?: Record<string, unknown>; json?: unknown };
const allowed = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

export async function invokeAPI(manifest: ServiceManifest, script: string, id: string, args: unknown,
  credential: string | undefined, externalChangeAllowed: boolean, signal?: AbortSignal, secrets?: SecretAttempt,
  authorize?: () => Promise<void>, oauth?: { account: string; credential: (signal: AbortSignal) => Promise<OAuthAccess>; reject: (revision: string) => Promise<void> }) {
  const definition = manifest.actions.find(candidate => candidate.id === id);
  if (!definition) throw new Error("Missing API action");
  const auth = !Array.isArray(manifest.auth) ? manifest.auth : undefined;
  requireAPIAuthHeader(auth);
  if (credential && /[\r\n]/.test(credential)) throw new Error("Replace the saved API credential with a single-line value.");
  if (definition.requireAuth && auth && auth.type !== "none" && !credential && !oauth) throw new APIAuthorizationRequired();
  const base = new URL(manifest.baseUrl);
  const basePath = base.pathname.endsWith("/") ? base.pathname : base.pathname + "/";
  const configured = credential ? [credential, ...(auth?.type === "http" && auth.scheme === "basic" && credential.includes(":") ?
    [credential.slice(0, credential.indexOf(":")), credential.slice(credential.indexOf(":") + 1)] : [])] : [];
  let authorizationRequired = false;
  const redact = (value: unknown) => {
    const output = secrets ? secrets.redact(value) : value;
    return configured.length ? redactSecrets(output, configured) : output;
  };
  const vm = sandbox({ timeoutMs: 55000, tools: [{
    name: "request",
    async execute(input, { signal }) {
      if (authorizationRequired) throw new APIAuthorizationRequired();
      const request = input as Request;
      if (!request || typeof request.path !== "string") throw new Error("API request requires a path");
      if (!secrets && SecretAttempt.references(request).length) throw new Error("The request did not receive those protected references.");
      const endpoint = new URL(request.path, base);
      if (endpoint.origin !== base.origin || endpoint.username || endpoint.password || endpoint.hash ||
        !(endpoint.pathname === base.pathname || endpoint.pathname.startsWith(basePath))) throw new Error("API request is outside its declared base URL");
      const method = String(request.method ?? "GET").toUpperCase();
      if (!allowed.includes(method) || (!externalChangeAllowed && !["GET", "HEAD"].includes(method))) throw new Error("This action is allowed to make read-only requests");
      const headers = new Headers({ accept: "application/json" });
      const seen = new Set<string>();
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        const lower = name.toLowerCase();
        const explicitAuthorization = lower === "authorization" && secrets?.hasReference(value) && !(definition.requireAuth && (auth?.type === "http" || auth?.type === "oauth2"));
        if (seen.has(lower) || (blockedHeaders.test(name) && !explicitAuthorization) || auth?.type === "apiKey" && lower === auth.name.toLowerCase()) throw new Error("Invalid API request header");
        seen.add(lower);
        const resolved = secrets ? secrets.substitute(value) : value;
        if (typeof resolved !== "string" || /[\x00-\x08\x0a-\x1f\x7f]/.test(resolved)) throw new Error("Invalid API request header");
        headers.set(name, resolved);
      }
      const query = (secrets ? secrets.substitute(request.query) : request.query) as Request["query"];
      for (const [key, value] of Object.entries(query ?? {})) {
        if (value != null) endpoint.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
      }
      if (definition.requireAuth && auth && credential) {
        if (auth.type === "apiKey") {
          if (auth.in === "header") headers.set(auth.name, credential);
          else endpoint.searchParams.set(auth.name, credential);
        } else if (auth.type === "http") {
          headers.set("authorization", auth.scheme === "bearer" ? "Bearer " + credential : "Basic " + Buffer.from(credential).toString("base64"));
        }
      }
      if (request.json !== undefined) headers.set("content-type", "application/json");
      const body = secrets ? secrets.substitute(request.json) : request.json;
      await authorize?.();
      signal.throwIfAborted();
      const account = await oauth?.credential(signal).catch(error => {
        if (error instanceof APIAuthorizationRequired) authorizationRequired = true;
        throw error;
      });
      if (authorizationRequired) throw new APIAuthorizationRequired();
      if (account) {
        if (oauth?.account !== account.account) {
          authorizationRequired = true;
          throw new APIAuthorizationRequired();
        }
        configured.push(account.secret);
        headers.set("authorization", "Bearer " + account.secret);
      }
      signal.throwIfAborted();
      const response = await streamPublic(endpoint, {
        method, httpsOnly: true, headers: Object.fromEntries(headers), signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        body: body === undefined ? undefined : Buffer.from(JSON.stringify(body)),
      });
      if (response.status === 401 && oauth && account) {
        authorizationRequired = true;
        await response.body?.cancel().catch(() => {});
        await oauth.reject(account.revision);
        throw new APIAuthorizationRequired();
      }
      const stream = response.body?.getReader();
      const bytes: Uint8Array[] = [];
      let size = 0;
      if (stream) try {
        for (;;) {
          const chunk = await stream.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > 2_000_000) throw new Error("The API response is too large");
          bytes.push(chunk.value);
        }
      } finally { await stream.cancel().catch(() => {}); }
      const text = Buffer.concat(bytes).toString("utf8");
      if (!response.ok) throw new Error("API returned HTTP " + response.status);
      if (!text.trim()) return null;
      try {
        const parsed = JSON.parse(text) as unknown;
        return redact(parsed);
      }
      catch { throw new Error("The API returned invalid JSON"); }
    },
  }] });
  try {
    const result = await vm.execute(installerCommand(script, manifest, id, args), { signal });
    if (authorizationRequired) throw new APIAuthorizationRequired();
    if (!result.ok) throw new Error(String(redact(result.error.message)));
    return redact(result.value ?? null);
  } finally { await vm.close(); }
}

export class APIServices {
  private readonly authorization: APIServiceAuthorization;
  private actions = new AbortController();

  constructor(private readonly vault: Vault, private readonly repository: Repository, private readonly approval: ServiceApproval,
    private readonly names: ServiceNames, private readonly secretInputs: SecretInputs, private readonly owner: () => BrowserWindow | undefined,
    private readonly forget: (id: string) => void) {
    this.authorization = new APIServiceAuthorization(vault);
  }

  get signal() { return this.actions.signal; }

  bind(signal?: AbortSignal) {
    return signal ? AbortSignal.any([signal, this.actions.signal]) : this.actions.signal;
  }

  destination(id: string) {
    const { view, manifest } = this.repository.get(id);
    if (view.kind !== "api" || !manifest) throw new Error("Choose an installed API service for this protected input.");
    requireAPIAuthHeader(manifest.auth);
    return publicURL(new URL(manifest.baseUrl), { httpsOnly: true }).href;
  }

  async credentialState(origin: ServiceOrigin) {
    const auth = origin.manifest?.auth;
    if (!auth || Array.isArray(auth) || auth.type === "none") return "notRequired";
    if (auth.type === "oauth2") return await this.authorization.configured(credentialKey(origin)) ? "configured" : "notConfigured";
    return await this.vault.serviceKey(credentialKey(origin)) ? "configured" : "notConfigured";
  }

  async credentialInfo(origin: ServiceOrigin) {
    const auth = origin.manifest?.auth;
    if (origin.view.kind !== "api") throw new Error("Choose an API service.");
    const mode = auth && !Array.isArray(auth) ? auth.type === "http" ? auth.scheme : auth.type : "none";
    const signInHost = auth && !Array.isArray(auth) && auth.type === "oauth2" ? new URL(auth.authorizationURL).host : undefined;
    return { mode, state: await this.credentialState(origin), signInHost };
  }

  async credentialStatus(origin: ServiceOrigin, args: unknown, approve: Permission) {
    if (!validateAgainstSchema(standardActions.api[0]!.inputSchema, args ?? {}).ok) throw new Error("Credential status does not accept arguments.");
    await this.approval.approveService(origin, "credentialStatus", approve, "Check this API service’s credentials", {});
    return { state: await this.credentialState(origin) };
  }

  async configureCredentials(id: string, args: unknown, approve: Permission, form: CredentialForm, signal?: AbortSignal, checkWorkspace?: () => void, login?: ServiceCaller["login"]) {
    const origin = this.repository.get(id);
    const destination = this.destination(id);
    const auth = origin.manifest?.auth;
    const schema = standardActions.api.find(action => action.id === "configureCredentials")!.inputSchema;
    if (!validateAgainstSchema(schema, args ?? {}).ok) throw new Error("API credential setup does not accept arguments.");
    if (!auth || Array.isArray(auth) || auth.type === "none") return { completed: true, completion: "notRequired", state: "notRequired" };
    await this.approval.approveService(origin, "configureCredentials", approve, "Configure this API service’s credential",
      auth.type === "oauth2" ? { destination, authorization: auth.authorizationURL, tokenEndpoint: auth.tokenURL } : { destination });
    const policy = this.approval.keys(id, "configureCredentials");
    const check = () => {
      signal?.throwIfAborted();
      checkWorkspace?.();
      if (this.repository.current(id) !== origin) throw new Error("The service changed. Review the destination before entering credentials.");
      if (this.approval.effective(policy) === "block") throw new ActionDenied("Credential setup is blocked by your action permissions.");
    };
    check();
    if (auth.type === "oauth2") {
      const title = "Connect " + this.names.name(origin.view);
      const connect = () => this.authorization.configure(credentialKey(origin), auth,
        active => authorizeAPI(auth, title, this.owner(), active), check, signal);
      if (!login) await connect();
      else if (await this.credentialState(origin) !== "configured") await login(origin.view, connect);
      return { completed: true, completion: "configured", state: "configured" };
    }
    const basic = auth.type === "http" && auth.scheme === "basic";
    const fields: UserForm["fields"] = basic ? [{ name: "username", label: "Username", kind: "text", contentType: "username" },
      { name: "password", label: "Password", kind: "secure", contentType: "password" }] :
      [{ name: "credential", label: auth.type === "apiKey" ? "API key" : "Access token", kind: "secure" }];
    await form({ fields, services: [{ name: this.names.name(origin.view), destination, saved: true }] }, async (values, active) => {
      if (basic && values.username!.includes(":")) throw new Error("A Basic authentication username cannot contain a colon.");
      const credential = basic ? `${values.username}:${values.password}` : values.credential!;
      await this.vault.saveServiceKey(credentialKey(origin), credential, { exact: basic, check: () => { active(); check(); } });
      this.forget(id);
    });
    return { completed: true, completion: "configured", state: "configured" };
  }

  async connectAccount(id: string, check: () => void) {
    const origin = this.repository.get(id);
    const auth = origin.manifest?.auth;
    if (origin.view.kind !== "api" || !auth || Array.isArray(auth) || auth.type !== "oauth2") throw new Error("This service does not use OAuth account sign-in.");
    await this.configureCredentials(id, {}, async () => {}, async () => {}, undefined, check);
  }

  async saveCredential(origin: ServiceOrigin, key: string, username?: string) {
    const id = origin.view.id;
    const auth = origin.manifest?.auth;
    if (username !== undefined) {
      if (!auth || Array.isArray(auth) || auth.type !== "http" || auth.scheme !== "basic") throw new Error("This service does not accept a username.");
      if (!username || username.includes(":") || !key) throw new Error("Enter a Basic authentication username without a colon and its password.");
      this.destination(id);
      await this.vault.saveServiceKey(credentialKey(origin), `${username}:${key}`, { exact: true });
      this.forget(id);
      return;
    }
    if (auth && !Array.isArray(auth) && auth.type === "oauth2") {
      if (key) throw new Error("Use account sign-in to connect this API service.");
      return this.authorization.clear(credentialKey(origin));
    }
    if (origin.view.kind === "api" && key.trim()) this.destination(id);
    this.forget(id);
    await this.vault.saveServiceKey(credentialKey(origin), key);
  }

  async invoke(origin: ServiceOrigin, actionID: string, input: unknown, script: string, references: SecretInputReference[], scope: SecretScope | undefined,
    signal: AbortSignal, approve: Permission, recorded: unknown, approved: boolean) {
    const { view, manifest } = origin;
    const id = view.id;
    const action = view.actions.find(item => item.id === actionID)!;
    const definition = manifest!.actions.find(item => item.id === actionID)!;
    let actionApproved = approved;
    const destination = this.destination(id);
    const secrets = references.length && scope ? new SecretAttempt(id, signal, scope.check, destination) : undefined;
    const approvedKeys = new Set<string>();
    try {
      const check = () => {
        signal.throwIfAborted();
        scope?.check();
        if (this.repository.current(id) !== origin) throw new Error("The service changed. Review the current version before using a secret.");
      };
      const inputWithReferences = secrets && scope ? await secrets.prepare(input, references, scope.id, this.secretInputs, async (key, field) => {
        if (await this.vault.secretOwner(key) !== id) throw new Error("This saved secret belongs to another service.");
        check();
        if (!approvedKeys.has(key)) {
          const policy = await this.vault.secretPolicy(key, id, actionID);
          if (policy === "block") throw new ActionDenied("The user did not allow this action to use the secret.");
          if (policy === "ask" && await approve("Use saved secret", `Allow ${this.names.name(view)} to use ${key} for this action?`,
            { service: id, action: actionID, key, destination }, undefined, true) === "always") await this.vault.setSecretAccess(key, id, "allow");
          approvedKeys.add(key);
        }
        check();
        return this.vault.serviceSecretField(key, id, destination, field);
      }, check) : input;
      const validation = validateAgainstSchema(definition.inputSchema, secrets ? secrets.substitute(inputWithReferences) : input, manifest!.$defs);
      if (!validation.ok) throw new Error(secrets ? "The protected action arguments did not match this service’s input schema." : "Invalid action arguments. " + validation.errors.join(" "));
      const key = credentialKey(origin);
      const auth = manifest!.auth;
      const oauth = auth && !Array.isArray(auth) && auth.type === "oauth2" ? auth : undefined;
      check();
      if ((await this.approval.actionPolicy(id, actionID)).effective === "block") throw new ActionDenied("This action is blocked by your action permissions.");
      check();
      const authorize = async () => {
        await this.repository.requireAccess(origin);
        const policy = (await this.approval.actionPolicy(id, actionID)).effective;
        if (policy === "block") throw new ActionDenied("This action is blocked by your action permissions.");
        if (policy === "ask" && !actionApproved) actionApproved = await this.approval.approveService(origin, actionID, approve, action.description, recorded);
        check();
      };
      await authorize();
      const credential = oauth ? undefined : await this.vault.serviceKey(key);
      check();
      const policyKeys = this.approval.keys(id, actionID);
      const accountID = oauth && definition.requireAuth ? await this.authorization.account(key) : undefined;
      check();
      const account = oauth && accountID ? {
        account: accountID,
        credential: async (signal: AbortSignal) => {
          const value = await this.authorization.credential(key, oauth, accountID, signal);
          check();
          const policy = this.approval.effective(policyKeys);
          if (policy === "block" || policy === "ask" && !actionApproved) throw new ActionDenied("Review this action’s current permissions.");
          check();
          return value;
        }, reject: (revision: string) => this.authorization.reject(key, revision),
      } : undefined;
      const result = await invokeAPI(manifest!, script, actionID, inputWithReferences, credential, definition.requireApproval === true,
        signal, secrets, authorize, account);
      const output = validateAgainstSchema(definition.outputSchema, result, manifest!.$defs);
      if (!output.ok) throw new Error(secrets ? "The protected action result did not match this service’s output schema." : "Invalid action result. " + output.errors.join(" "));
      return result;
    } finally { secrets?.clear(); }
  }

  retire(origin: ServiceOrigin) { this.authorization.cancel(credentialKey(origin)); }

  interrupt() {
    this.actions.abort(new Error("The Profile changed during the API action."));
    this.actions = new AbortController();
    this.authorization.close();
  }

  close() {
    this.actions.abort(new Error("The Profile closed during the API action."));
    this.authorization.close();
  }
}
