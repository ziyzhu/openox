import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { bytesHash } from "../../Storage/StorageRoot";

type Fields = Record<string, unknown>;
export type MCPFileCapabilities = { resources: boolean; skills: boolean; skillDirectories: boolean };
export type MCPResourceEntry = { uri: string; mimeType?: string; size?: number; digest?: string };

const maximumComponentBytes = 200;
const maximumPathBytes = 3_000;
const maximumBytes = 10 * 1024 * 1024;
export const nestedResource = "~value";

const text = (value: unknown) => typeof value === "string" ? value : undefined;

export function mcpFileCapabilities(client: Client): MCPFileCapabilities {
  const capabilities = (client.getServerCapabilities() ?? {}) as Fields;
  const skills = (capabilities.extensions as Fields | undefined)?.["io.modelcontextprotocol/skills"] as Fields | undefined;
  return { resources: !!capabilities.resources, skills: !!skills, skillDirectories: skills?.directoryRead === true };
}

export function encodeComponent(value: string) {
  if (value === "." || value === "..") return value.replaceAll(".", "%2E");
  const encoded = [...Buffer.from(value)].map(byte => {
    const character = String.fromCharCode(byte);
    return /[A-Za-z0-9\-_.!$&'()+,;=@]/.test(character) ? character : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }).join("");
  return encoded.startsWith(".") ? "%2E" + encoded.slice(1) : encoded;
}

export function resourceComponents(uri: string) {
  const match = /^([^:]+):([^?#]*)(.*)$/s.exec(uri);
  if (!match) return ["~opaque", encodeComponent(uri)];
  const scheme = encodeComponent(match[1]!.toLowerCase());
  const rest = match[2]!;
  let parts: string[];
  if (rest.startsWith("//")) {
    const [authority, ...path] = rest.slice(2).split("/");
    const components = path.join("/").replace(/^\/+/, "");
    parts = [scheme, authority ? encodeComponent(authority) : "~empty", ...components ? components.split("/").map(part => part ? encodeComponent(part) : "~empty") : []];
  } else parts = [scheme, "~opaque", rest ? encodeComponent(rest) : "~empty"];
  if (match[3]) parts[parts.length - 1] += "~suffix" + encodeComponent(match[3]);
  const bounded = parts.map(part => Buffer.byteLength(part) > maximumComponentBytes ? "~sha256-" + bytesHash(part) : part);
  return Buffer.byteLength(bounded.join("/")) > maximumPathBytes ? [scheme, "~sha256-" + bytesHash(uri)] : bounded;
}

export const serverSkillName = (value: unknown) => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) ? value : undefined;

export async function mcpPage(client: Client, method: string, key: string, cursor: string | undefined, signal: AbortSignal | undefined, params: Fields = {}) {
  const result = await client.request({ method, params: { ...params, ...cursor ? { cursor } : {} } } as never, ResultSchema, { timeout: 15_000, signal }) as Fields;
  const items = result[key];
  if (!Array.isArray(items)) throw new Error("The MCP server returned an invalid response.");
  const next = text(result.nextCursor) || undefined;
  if (next && next === cursor) throw new Error(`The MCP server repeated its cursor for ${method}.`);
  return { items: items as Fields[], next };
}

export async function readMCPResource(client: Client, entry: MCPResourceEntry, signal: AbortSignal | undefined) {
  const { contents } = await client.readResource({ uri: entry.uri }, { timeout: 45_000, signal });
  if (!contents.length) throw new Error("The MCP server returned no content for this resource.");
  const [part] = contents as Fields[];
  const data = contents.length > 1 ? Buffer.from(JSON.stringify(contents, null, 2) + "\n")
    : typeof part!.text === "string" ? Buffer.from(part!.text)
    : typeof part!.blob === "string" ? Buffer.from(part!.blob, "base64") : undefined;
  if (!data) throw new Error("The MCP resource has neither text nor data.");
  if (data.byteLength > maximumBytes) throw new Error("The MCP resource is larger than 10 MB.");
  if (entry.digest && (entry.size !== undefined && entry.size !== data.byteLength || entry.digest.toLowerCase() !== "sha256:" + bytesHash(data))) {
    throw new Error("The MCP skill file does not match its manifest.");
  }
  return { data, mimeType: entry.mimeType ?? text(part!.mimeType) };
}
