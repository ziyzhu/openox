import { createHash, createPublicKey, randomUUID, verify, type JsonWebKey } from "node:crypto";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { receiveOAuthCallback } from "../../../../Services/OAuthWebLogin";
import { validID } from "../../../../Storage/StorageRoot";

const issuer = "https://auth.openai.com";
const redirect = new URL("http://127.0.0.1:1455/auth/callback");
const resource = "https://api.openai.com/v1";
const scope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const expiredCodes = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_revoked", "refresh_token_invalidated", "refresh_token_reused"]);

export type ChatGPTRegistration = { clientId: string; subject: string; email?: string; sessionID?: string };
type ChatGPTTokens = OAuthCredential & ChatGPTRegistration & { idToken: string; scopes: string[] };
type TokenResponse = { access_token?: string; refresh_token?: string; id_token?: string; expires_in?: number; token_type?: string; scope?: string };

export function chatGPTRegistration(credential: unknown): ChatGPTRegistration | undefined {
  if (!credential || typeof credential !== "object") return;
  const value = credential as Partial<ChatGPTRegistration>;
  if (typeof value.clientId === "string" && value.clientId && typeof value.subject === "string" && value.subject) {
    return { clientId: value.clientId, subject: value.subject, email: typeof value.email === "string" ? value.email : undefined,
      sessionID: typeof value.sessionID === "string" ? value.sessionID : undefined };
  }
}

export function chatGPTConnected(credential?: OAuthCredential): boolean {
  const scopes = credential?.scopes;
  return !!credential?.access && Array.isArray(scopes) && ["resource.invoke", "chatgpt.tokens.use.direct"].every(value => scopes.includes(value));
}

export const chatGPTAccountHeader = "x-openox-chatgpt-account";

export function chatGPTAccountBinding(account: ChatGPTRegistration) {
  return createHash("sha256").update(JSON.stringify([account.clientId, account.subject, account.sessionID])).digest("base64url");
}

function identityURL(value: unknown) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (url?.origin !== issuer || url.username || url.password) throw new Error("ChatGPT identity configuration is invalid.");
  return url;
}

export function chatGPTOAuth(saved: () => Promise<OAuthCredential | ChatGPTRegistration | undefined>, request = fetch) {
  async function configuration(signal: AbortSignal) {
    const result = await request(issuer + "/.well-known/openid-configuration", { signal, redirect: "error" });
    if (result.status !== 200) throw new Error("ChatGPT identity metadata is unavailable.");
    const metadata = await result.json();
    if (metadata?.issuer !== issuer) throw new Error("ChatGPT identity configuration is invalid.");
    return metadata;
  }

  async function identity(token: string, clientId: string, signal: AbortSignal, nonce?: string) {
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error("ChatGPT returned an invalid ID token.");
    const [encodedHeader, encodedClaims, signature] = parts as [string, string, string];
    const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
    const claims = JSON.parse(Buffer.from(encodedClaims, "base64url").toString("utf8"));
    if (header?.alg !== "RS256" || typeof header.kid !== "string") throw new Error("ChatGPT returned an invalid ID token.");
    const metadata = await configuration(signal);
    const response = await request(identityURL(metadata.jwks_uri), { signal, redirect: "error" });
    if (response.status !== 200) throw new Error("ChatGPT ID-token signing keys are unavailable.");
    const { keys } = await response.json();
    const key = Array.isArray(keys) && keys.find((item: JsonWebKey & { kid?: string }) => item?.kid === header.kid && item.kty === "RSA" &&
      (item.use === undefined || item.use === "sig") && (item.alg === undefined || item.alg === "RS256") && typeof item.n === "string" && typeof item.e === "string");
    if (!key || !verify("RSA-SHA256", Buffer.from(`${encodedHeader}.${encodedClaims}`), createPublicKey({ key, format: "jwk" }), Buffer.from(signature, "base64url"))) {
      throw new Error("ChatGPT ID-token signature could not be verified.");
    }
    const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    if (claims?.iss !== issuer || !audiences.includes(clientId) || audiences.length > 1 && claims.azp !== clientId ||
      typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000 || typeof claims.sub !== "string" || !claims.sub ||
      nonce !== undefined && claims.nonce !== nonce) throw new Error("ChatGPT ID-token identity, expiry, or nonce is invalid.");
    return { subject: claims.sub as string, email: typeof claims.email === "string" ? claims.email : undefined };
  }

  async function postToken(values: Record<string, string>, signal: AbortSignal) {
    const response = await request(issuer + "/api/accounts/oauth/token", { method: "POST", body: new URLSearchParams(values), redirect: "error", signal });
    const body = await response.json().catch(() => undefined);
    if (!response.ok) {
      const code = typeof body?.error === "string" ? body.error : body?.error?.code;
      if (values.grant_type === "refresh_token" && [400, 401].includes(response.status) && expiredCodes.has(code)) return undefined;
      throw new Error(`ChatGPT token endpoint returned HTTP ${response.status}.`);
    }
    if (!body || typeof body !== "object") throw new Error("ChatGPT returned a malformed token response.");
    return body as TokenResponse;
  }

  function tokens(body: TokenResponse, registration: ChatGPTRegistration, previous?: OAuthCredential): ChatGPTTokens {
    if (typeof body.access_token !== "string" || !body.access_token || typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0 || body.token_type?.toLowerCase() !== "bearer") throw new Error("ChatGPT returned invalid token credentials.");
    return { type: "oauth", ...registration, sessionID: previous ? registration.sessionID : randomUUID(), access: body.access_token, expires: Date.now() + body.expires_in * 1000,
      refresh: body.refresh_token ?? previous?.refresh ?? "", idToken: body.id_token ?? (typeof previous?.idToken === "string" ? previous.idToken : ""),
      scopes: body.scope?.split(/\s+/) ?? (Array.isArray(previous?.scopes) ? previous.scopes : []) };
  }

  const auth: OAuthAuth = {
    name: "ChatGPT", isSubscription: true, loginLabel: "Continue with ChatGPT",
    async login(interaction, options) {
      const device = options?.getDeviceId?.();
      if (!device || !validID(device)) throw new Error("ChatGPT sign-in requires a device ID.");
      const current = await saved();
      const registration = chatGPTRegistration(current);
      const credential = current && "type" in current ? current : undefined;
      const verifier = randomUUID() + randomUUID();
      const state = randomUUID();
      const nonce = randomUUID();
      const url = new URL(issuer + "/api/accounts/authorize");
      url.search = new URLSearchParams({ client_id: registration?.clientId ?? "dynamic_agent_client", response_type: "code",
        ext_agent_host_id: "urn:uuid:" + device.toLowerCase(), redirect_uri: redirect.href, resource, scope, state, nonce,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
      if (registration) {
        if (registration.email) url.searchParams.set("login_hint", registration.email);
        if (typeof credential?.idToken === "string" && credential.idToken) url.searchParams.set("id_token_hint", credential.idToken);
        if (credential?.access && !chatGPTConnected(credential)) url.searchParams.set("prompt", "consent");
      } else url.searchParams.set("agent_name_hint", options?.agentName ?? "OpenOx");
      const callback = await receiveOAuthCallback(redirect, state, interaction.signal, async signal => {
        interaction.notify({ type: "auth_url", url: url.href });
        const input = await interaction.prompt({ type: "manual_code", message: "Finish signing in with ChatGPT in your browser.", placeholder: redirect.href, signal });
        const pasted = URL.parse(input.trim());
        if (!pasted) throw new Error("Paste the full ChatGPT callback URL.");
        return pasted;
      });
      if (callback.searchParams.has("error")) throw new Error("ChatGPT login was declined. Allow OpenOx to use your ChatGPT plan to connect.");
      const code = callback.searchParams.get("code");
      const returnedClient = callback.searchParams.get("client_id");
      const clientId = returnedClient ?? registration?.clientId;
      if (!code || !clientId || clientId === "dynamic_agent_client" || registration && returnedClient && returnedClient !== registration.clientId) {
        throw new Error("ChatGPT did not return the expected OpenOx registration.");
      }
      const signal = AbortSignal.any([interaction.signal, AbortSignal.timeout(30_000)]);
      const body = await postToken({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirect.href, code_verifier: verifier, resource }, signal);
      if (typeof body?.id_token !== "string") throw new Error("ChatGPT did not return an ID token.");
      const account = await identity(body.id_token, clientId, signal, nonce);
      if (registration && registration.subject !== account.subject) throw new Error("ChatGPT returned a different account. The existing connection was not changed.");
      return tokens(body, { ...account, clientId });
    },
    async refresh(previous, signal) {
      const registration = chatGPTRegistration(previous);
      if (!registration || !previous.refresh) throw new Error("ChatGPT session expired. Continue with ChatGPT again.");
      const body = await postToken({ grant_type: "refresh_token", refresh_token: previous.refresh, client_id: registration.clientId, resource }, signal);
      if (!body || typeof body.id_token === "string" && (await identity(body.id_token, registration.clientId, signal)).subject !== registration.subject) {
        return { ...registration, type: "oauth", access: "", refresh: "", expires: Number.MAX_SAFE_INTEGER, scopes: [] };
      }
      return tokens(body, registration, previous);
    },
    async toAuth(credential) {
      const account = chatGPTRegistration(credential);
      if (!account || !chatGPTConnected(credential)) throw new Error("Continue with ChatGPT to allow OpenOx to use your plan.");
      return { apiKey: credential.access, headers: { [chatGPTAccountHeader]: chatGPTAccountBinding(account) } };
    },
  };

  async function revoke(credential: OAuthCredential) {
    const registration = chatGPTRegistration(credential);
    if (!registration || !credential.refresh) return;
    const signal = AbortSignal.timeout(30_000);
    const metadata = await configuration(signal);
    const result = await request(identityURL(metadata.revocation_endpoint), { method: "POST", redirect: "error", signal,
      body: new URLSearchParams({ token: credential.refresh, token_type_hint: "refresh_token", client_id: registration.clientId }) });
    if (result.status !== 200) throw new Error("ChatGPT session revocation was not confirmed.");
  }

  return { auth, revoke };
}
