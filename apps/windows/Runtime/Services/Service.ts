import type { RemoteMCPFileTransfer } from "./MCP/RemoteMCPAttachments";
import type { Action, ServiceManifest } from "@openox/protocol/manifest";
import type { Service as ServiceView, UserForm, WebSession } from "../../Windows/Shared/contracts";
import type { RepositoryRecord } from "./Repository/MountedRepositoryStore";
import { publicURL } from "./Web/PublicWeb/WebFetchClient";
import { bytesHash } from "../Storage/StorageRoot";
import type { WebConversationOwner } from "./Web/WebConversation";
import { WebConversationContract } from "./Web/WebConversationContract";

export type ServiceOrigin = { view: ServiceView; deviceActions?: Action[]; path?: string; manifest?: ServiceManifest; transport?: string; faviconUrl?: string;
  userWritten?: boolean; repositoryID?: string; mountedRepository?: RepositoryRecord; sourceDigest?: string };
export type ServiceCandidate = ServiceOrigin & { repositoryID: string };
export type InvalidService = { id: string; domain: string; kind: "web" | "api"; name: string; repositoryID: string;
  mountedRepository?: RepositoryRecord; validationError: string };
export type Permission = (title: string, detail: string, args?: unknown, signal?: AbortSignal, always?: boolean) => Promise<"always" | void>;
export type CredentialForm = (form: UserForm, submit: (values: Record<string, string>, check: () => void) => Promise<void>) => Promise<void>;
export type WebRoute = { session?: WebSession; pageUrl?: string };

export class ServiceUnavailable extends Error {}

export const webAddress = (value: string) => /^https?:\/\//i.test(value);

export type ServiceCaller = RemoteMCPFileTransfer & { owner?: WebConversationOwner; choose?(title: string, detail: string, choices: string[]): Promise<string>; login?(service: ServiceView, connect: () => Promise<unknown>): Promise<void> };

export function webURL(address: string) {
  const parsed = new URL(address);
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("Enter a valid HTTP or HTTPS address");
  return parsed;
}

export function supportsSessions({ view, manifest }: ServiceOrigin) {
  return view.kind === "web" && ["listSessions", "login"].every(id => manifest?.actions.some(action => action.id === id));
}

export function supportsConversation({ view, manifest }: ServiceOrigin) {
  return view.kind === "web" && !!manifest?.actions.some(action => action.id === WebConversationContract.actionID);
}

export function serviceDestination(text: string, domain: string) {
  const url = publicURL(new URL(text), { httpsOnly: true });
  if (url.hostname !== domain && !url.hostname.endsWith("." + domain)) throw new Error("The execution URL is outside this service’s domain.");
  return url;
}

export function credentialKey(origin: ServiceOrigin, transport = origin.view.kind === "mcp" ? undefined : origin.transport) {
  const auth = origin.manifest?.auth;
  const normalized = auth && !Array.isArray(auth) ? Object.entries(auth).sort(([a], [b]) => a.localeCompare(b)) : null;
  const url = origin.view.url ? new URL(origin.view.url).href : undefined;
  const binding = [url, normalized, transport === "auto" ? "streamable-http" : transport];
  if (auth && !Array.isArray(auth) && auth.type === "oauth2") binding.push(origin.repositoryID);
  const scope = bytesHash(JSON.stringify(binding));
  return origin.view.id + ":" + scope;
}

export function repositoryProvenance(source: { repositoryID?: string; mountedRepository?: RepositoryRecord }) {
  return source.mountedRepository ? "mounted" : source.repositoryID === "bundled" ? "bundled" : source.repositoryID === "local" ? "local" : "remote";
}
