import type { APIAuth } from "@openox/protocol/manifest";
import { randomBytes } from "node:crypto";
import type { Vault } from "../../../Windows/Main/providers";
import { publicURL, streamPublic } from "../Web/PublicWeb/WebFetchClient";

type OAuth = Extract<APIAuth, { type: "oauth2" }>;
type Credential = OAuthAccess & { version: 1; refreshToken?: string; expiresAt: number; scopes: string[]; rejected?: true };
export type OAuthAccess = { secret: string; revision: string; account: string };

export class APIAuthorizationRequired extends Error {
  readonly code = "authentication_required";
  constructor() { super("Connect this API service before running its authenticated actions."); }
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32_000 && !/[\x00-\x20\x7f]/.test(value);
}

function readCredential(raw?: string): Credential | undefined {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as Credential;
    if (parsed.version === 1 && validBearer(parsed.secret) && Number.isFinite(parsed.expiresAt) && typeof parsed.revision === "string" && typeof parsed.account === "string" &&
      Array.isArray(parsed.scopes) && parsed.scopes.every(scope => typeof scope === "string") &&
      (parsed.refreshToken === undefined || validToken(parsed.refreshToken)) &&
      (parsed.rejected === undefined || parsed.rejected === true)) return parsed;
  } catch {}
}

function validBearer(value: unknown): value is string {
  return typeof value === "string" && value.length <= 32_000 && /^[A-Za-z0-9._~+/\-]+=*$/.test(value);
}

export class APIServiceAuthorization {
  private readonly operations = new Map<string, { signal: AbortSignal; abort: () => void }>();
  private readonly refreshes = new Map<string, Promise<Credential>>();

  constructor(private readonly vault: Vault) {}

  async configured(key: string) {
    const credential = readCredential(await this.vault.serviceKey(key));
    return !!credential && !credential.rejected && (credential.expiresAt > Date.now() || !!credential.refreshToken);
  }

  async account(key: string) {
    const credential = readCredential(await this.vault.serviceKey(key));
    if (!credential || credential.rejected ||
      credential.expiresAt <= Date.now() && !credential.refreshToken) throw new APIAuthorizationRequired();
    return credential.account;
  }

  async configure(key: string, auth: OAuth, signIn: (signal: AbortSignal) => Promise<URLSearchParams>, check: () => void, signal?: AbortSignal) {
    if (this.operations.has(key)) throw new Error("This API account already has an authorization in progress.");
    const operation = this.begin(key, signal, 5 * 60_000);
    try {
      check();
      const form = await signIn(operation.signal);
      check();
      const credential = await this.exchange(auth, form, operation.signal);
      await this.vault.saveServiceKey(key, JSON.stringify(credential), { check: () => {
        operation.signal.throwIfAborted();
        check();
      } });
    } finally { this.finish(key, operation); }
  }

  async credential(key: string, auth: OAuth, account: string, signal?: AbortSignal): Promise<OAuthAccess> {
    signal?.throwIfAborted();
    const raw = await this.vault.serviceKey(key);
    signal?.throwIfAborted();
    const value = readCredential(raw);
    if (!value || value.rejected || value.account !== account) throw new APIAuthorizationRequired();
    if (value.expiresAt > Date.now() + 60_000 || !value.refreshToken && value.expiresAt > Date.now()) {
      return { secret: value.secret, revision: value.revision, account: value.account };
    }
    if (!value.refreshToken) throw new APIAuthorizationRequired();
    let refresh = this.refreshes.get(key);
    if (!refresh) {
      if (this.operations.has(key)) throw new Error("Complete API account authorization before invoking this action.");
      const operation = this.begin(key, undefined, 30_000);
      const refreshToken = value.refreshToken;
      refresh = (async () => {
        try {
          const result = await this.exchange(auth, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }), operation.signal, value);
          await this.replace(key, raw, JSON.stringify(result), operation.signal);
          return result;
        } catch (error) {
          if (error instanceof APIAuthorizationRequired) await this.replace(key, raw, "", operation.signal);
          throw error;
        } finally {
          this.finish(key, operation);
          this.refreshes.delete(key);
        }
      })();
      this.refreshes.set(key, refresh);
    }
    const result = await this.awaitRefresh(refresh, signal);
    if (result.account !== account) throw new APIAuthorizationRequired();
    return { secret: result.secret, revision: result.revision, account: result.account };
  }

  async reject(key: string, revision: string) {
    await this.vault.modifyServiceKey(key, current => {
      const credential = readCredential(current);
      return credential?.revision === revision ? JSON.stringify({ ...credential, rejected: true }) : current ?? "";
    });
  }

  async clear(key: string) {
    this.cancel(key);
    await this.vault.saveServiceKey(key, "");
  }

  cancel(key: string) { this.operations.get(key)?.abort(); }
  close() { for (const operation of this.operations.values()) operation.abort(); }

  private async awaitRefresh(refresh: Promise<Credential>, signal?: AbortSignal) {
    if (!signal) return refresh;
    signal.throwIfAborted();
    const stop = Promise.withResolvers<never>();
    const abort = () => stop.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const value = await Promise.race([refresh, stop.promise]);
      signal.throwIfAborted();
      return value;
    } finally { signal.removeEventListener("abort", abort); }
  }

  private begin(key: string, signal: AbortSignal | undefined, timeout: number) {
    const controller = new AbortController();
    const operation = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      abort: () => controller.abort(new Error("API account authorization was canceled.")) };
    this.operations.set(key, operation);
    return operation;
  }

  private finish(key: string, operation: { signal: AbortSignal }) {
    if (this.operations.get(key) === operation) this.operations.delete(key);
  }

  private replace(key: string, expected: string | undefined, value: string, signal: AbortSignal) {
    const check = () => signal.throwIfAborted();
    return this.vault.modifyServiceKey(key, current => {
      check();
      if (current !== expected) throw new Error("The API account changed. Run the action again.");
      return value;
    }, check);
  }

  private async exchange(auth: OAuth, form: URLSearchParams, signal: AbortSignal, previous?: Credential): Promise<Credential> {
    form.set("client_id", auth.clientID);
    const endpoint = publicURL(new URL(auth.tokenURL), { httpsOnly: true });
    try {
      const response = await streamPublic(endpoint, { method: "POST", httpsOnly: true, signal,
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: Buffer.from(form.toString()) });
      const reader = response.body?.getReader();
      const bytes: Uint8Array[] = [];
      let size = 0;
      if (reader) try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 64_000) throw new Error();
          bytes.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      const raw = JSON.parse(Buffer.concat(bytes).toString("utf8"));
      if (previous && response.status === 400 && raw?.error === "invalid_grant") throw new APIAuthorizationRequired();
      const scopes = typeof raw?.scope === "string" ? raw.scope.split(/\s+/).filter(Boolean) : previous?.scopes ?? auth.scopes;
      const lifetime = raw?.expires_in ?? 3600;
      const expiresAt = Date.now() + lifetime * 1000;
      if (!response.ok || !validBearer(raw?.access_token) || String(raw.token_type).toLowerCase() !== "bearer" ||
        !Number.isFinite(lifetime) || lifetime <= 0 || !Number.isFinite(expiresAt) || !auth.scopes.every(scope => scopes.includes(scope)) ||
        raw.refresh_token !== undefined && !validToken(raw.refresh_token)) throw new Error();
      signal.throwIfAborted();
      return { version: 1, secret: raw.access_token, refreshToken: raw.refresh_token ?? previous?.refreshToken,
        expiresAt, scopes, revision: randomBytes(16).toString("hex"),
        account: previous?.account ?? randomBytes(16).toString("hex") };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof APIAuthorizationRequired) throw error;
      throw new Error("API account authorization failed. Sign in and grant the required permissions.");
    }
  }
}
