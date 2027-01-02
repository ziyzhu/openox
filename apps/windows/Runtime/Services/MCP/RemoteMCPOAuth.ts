import { auth, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomBytes } from "node:crypto";
import type { Vault } from "../../../Windows/Main/providers";
import { receiveOAuthCallback } from "../OAuthWebLogin";
import { publicURL, requestPublic } from "../Web/PublicWeb/WebFetchClient";

const callback = new URL("http://127.0.0.1:49213/oauth/callback");
function oauthURL(url: URL) {
  return publicURL(url, { httpsOnly: true });
}

export function remoteMCPEndpoint(input: string) {
  const address = input.trim();
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : "https://" + address);
  if (url.hash) throw new Error("Enter a valid MCP endpoint without a fragment.");
  return oauthURL(url);
}

async function oauthFetch(input: string | URL | Request, init: RequestInit | undefined, signal: AbortSignal) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000), ...(init?.signal ? [init.signal] : [])]);
  const source = new Request(input, { ...init, signal: requestSignal });
  const url = new URL(source.url);
  const body = source.body ? Buffer.from(await source.arrayBuffer()) : undefined;
  const reply = await requestPublic(url, { method: source.method, headers: Object.fromEntries(source.headers), body,
    signal: requestSignal, maximumBytes: 1_048_576, httpsOnly: true });
  return new Response(reply.body.length ? new Uint8Array(reply.body) : null, { status: reply.status, statusText: reply.statusText, headers: reply.headers });
}

type StoredOAuth = { client?: OAuthClientInformationMixed; tokens?: OAuthTokens };
type Challenge = { scope?: string; resourceMetadataUrl?: URL };

export class RemoteMCPOAuth implements OAuthClientProvider {
  private stateValue = randomBytes(32).toString("base64url");
  private verifier?: string;
  private discovery?: OAuthDiscoveryState;
  private authorization?: URL;
  readonly redirectUrl = callback;
  readonly clientMetadata = { client_name: "OpenOx", redirect_uris: [callback.href], token_endpoint_auth_method: "none" as const,
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };

  constructor(private vault: Vault, private key: string, private endpoint: URL, private signal: AbortSignal) {}

  private async read(): Promise<StoredOAuth> {
    return JSON.parse(await this.vault.serviceKey(this.key) ?? "{}");
  }

  private async save(update: (value: StoredOAuth) => StoredOAuth | undefined) {
    await this.vault.modifyServiceKey(this.key, current => {
      this.signal.throwIfAborted();
      const value = update(JSON.parse(current ?? "{}"));
      return value ? JSON.stringify(value) : "";
    }, () => this.signal.throwIfAborted());
  }
  state() { return this.stateValue; }
  async clientInformation() { return (await this.read()).client; }
  async saveClientInformation(client: OAuthClientInformationMixed) { await this.save(value => ({ ...value, client })); }
  async tokens() { return (await this.read()).tokens; }
  async saveTokens(tokens: OAuthTokens) { await this.save(value => ({ ...value, tokens })); }
  saveCodeVerifier(verifier: string) { this.verifier = verifier; }
  codeVerifier() {
    if (!this.verifier) throw new Error("The MCP authorization attempt expired.");
    return this.verifier;
  }
  redirectToAuthorization(url: URL) { this.authorization = oauthURL(url); }
  discoveryState() { return this.discovery; }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    const authority = oauthURL(new URL(state.authorizationServerUrl));
    const metadata = state.authorizationServerMetadata;
    if (!metadata || oauthURL(new URL(metadata.issuer)).href !== authority.href) throw new Error("The MCP authorization server did not verify its issuer.");
    this.discovery = state;
  }
  async validateResourceURL(_server: URL | string, resource?: string) {
    if (!resource || oauthURL(new URL(resource)).href !== this.endpoint.href) throw new Error("The MCP authorization resource does not match the service endpoint.");
    return this.endpoint;
  }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    if (scope === "all" || scope === "discovery") this.discovery = undefined;
    if (scope === "all") await this.save(() => undefined);
    if (scope === "tokens") await this.save(value => ({ client: value.client }));
    if (scope === "client") await this.save(value => ({ tokens: value.tokens }));
  }

  async authorize(challenge: Challenge, signal: AbortSignal, confirm: () => Promise<void>, open: (url: URL) => Promise<void>) {
    oauthURL(this.endpoint);
    const options = { serverUrl: this.endpoint, ...challenge, fetchFn: (input: string | URL | Request, init?: RequestInit) => oauthFetch(input, init, signal) };
    const result = await auth(this, options);
    if (result === "AUTHORIZED") return;
    const authorization = this.authorization;
    if (!authorization) throw new Error("The MCP authorization server did not provide a sign-in page.");
    await confirm();
    const resultURL = await receiveOAuthCallback(callback, this.stateValue, signal, () => open(authorization));
    const code = resultURL.searchParams.get("code");
    if (!code || resultURL.searchParams.has("error")) throw new Error("Service sign-in was declined.");
    if (await auth(this, { ...options, authorizationCode: code }) !== "AUTHORIZED") throw new Error("The MCP authorization did not complete.");
  }
}
