import type { WebSession } from "../../../Windows/Shared/contracts";
import { serviceDestination, type ServiceOrigin } from "../Service";
import { credentialDomain } from "./SecretRequestGuard";

export function websiteCredentialDestination(origin: ServiceOrigin) {
  const { manifest } = origin;
  if (origin.view.kind !== "web" || !manifest?.actions.some(action => action.id === "login") ||
    Array.isArray(manifest.auth) && !manifest.auth.some(method => method.type === "password")) return;
  try { return serviceDestination(manifest.baseUrl, credentialDomain(manifest.domain)).origin; }
  catch { return undefined; }
}

export class WebAuthenticationError extends Error {
  readonly code = "authentication_required";
}

export function serviceSessions(result: unknown, domain: string): WebSession[] {
  if (!Array.isArray(result)) throw new Error("Service sessions must be returned as an array.");
  const seen = new Set<string>();
  return result.map(session => {
    if (!session || typeof session.id !== "string" || !session.id || typeof session.label !== "string" || !session.label ||
      typeof session.url !== "string" || Object.keys(session).length !== 3 || seen.has(session.id)) throw new Error("The service returned an invalid session descriptor.");
    serviceDestination(session.url, domain);
    seen.add(session.id);
    return { id: session.id, label: session.label, url: session.url };
  });
}

export class ServiceAccess {
  private readonly signedIn = new Set<string>();

  has(id: string) { return this.signedIn.has(id); }

  confirm(id: string) { this.signedIn.add(id); }

  forget(id: string) { this.signedIn.delete(id); }
}
