import { validateServiceManifest, type Action } from "@openox/protocol/manifest";
import { validateMCPManifest } from "@openox/protocol/catalog";
import { remoteMCPEndpoint } from "./MCP/RemoteMCPOAuth";
import type { ServiceOrigin } from "./Service";

const deviceActions: Record<string, string[]> = {
  calendar: ["addEvent"], contacts: ["search"], location: ["current", "resolve", "searchNearby", "openInMaps"],
  messages: ["compose"], notifications: ["schedule", "cancel"], reminders: ["add"],
};

export function localizedManifest(manifest: Record<string, unknown>, locale: string | undefined): Record<string, unknown> {
  const { locales, ...rest } = manifest;
  const overlay = locale ? (locales as Record<string, Record<string, unknown>> | undefined)?.[locale] : undefined;
  if (!overlay || typeof overlay !== "object") return rest;
  const actionOverlays = overlay.actions as Record<string, { label?: string; description?: string }> | undefined;
  return { ...rest,
    ...typeof overlay.name === "string" ? { name: overlay.name } : {},
    ...typeof overlay.description === "string" ? { description: overlay.description } : {},
    ...actionOverlays && Array.isArray(rest.actions) ? { actions: rest.actions.map((action: Record<string, unknown>) => {
      const entry = typeof action?.id === "string" ? actionOverlays[action.id] : undefined;
      return entry ? { ...action, ...entry.label !== undefined ? { label: entry.label } : {}, ...entry.description !== undefined ? { description: entry.description } : {} } : action;
    }) } : {} };
}

export function mcpIdentity(host: string) {
  return host.toLowerCase().split(".").map(label => label.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""))
    .filter(Boolean).join(".").slice(0, 180).replace(/[.-]+$/g, "") || "mcp";
}

export function mcpManifest(id: string, raw: Record<string, unknown>) {
  const endpoint = typeof raw?.endpoint === "string" ? remoteMCPEndpoint(raw.endpoint) : undefined;
  const compatibleID = raw?.id === id && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(id) ? mcpIdentity(id) : id;
  const normalized = { ...raw };
  if (compatibleID !== id) normalized.id = compatibleID;
  for (const key of ["description", "faviconUrl", "transport", "locales"]) {
    if (normalized[key] === null) delete normalized[key];
  }
  const validated = validateMCPManifest(compatibleID, normalized);
  if ("error" in validated) throw new Error(validated.error);
  return { ...validated, id, endpoint: endpoint?.href ?? validated.endpoint };
}

function serviceAction(action: Action) {
  return { id: action.id, label: action.label, description: action.description ?? action.label ?? action.id, approval: action.requireApproval ? "Always ask" : "Run without asking", input: action.inputSchema };
}

export function decodeService(source: Record<string, unknown>, kind: string, name: string, locale?: string): ServiceOrigin | undefined {
  const data = locale ? localizedManifest(source, locale) : source;
  if (kind === "mcp") {
    try {
      const { endpoint: url, name: title, description, transport = "auto", faviconUrl } = mcpManifest(name, data);
      return { view: { id: "mcp:" + name, name: title, description: description ?? url, kind: "mcp", url, transport, icon: faviconUrl, actions: [] }, transport, faviconUrl };
    } catch { return; }
  }
  if (kind === "ios") {
    const actions = (Array.isArray(data.actions) ? data.actions : []) as Action[];
    const supported = deviceActions[name];
    if (!supported || typeof data.name !== "string") return;
    return { view: { id: "device:" + name, name: data.name, description: String(data.description ?? ""), kind: "device",
      actions: actions.filter(action => supported.includes(action.id)).map(serviceAction) }, deviceActions: actions };
  }
  const { faviconUrl, ...normalized } = data;
  const validation = validateServiceManifest(normalized, "builtin");
  if (!validation.ok || validation.manifest.domain !== name) return;
  const manifest = validation.manifest;
  const serviceKind = manifest.kind === "api" ? "api" : "web";
  return { view: { id: serviceKind + ":" + name, name: manifest.name, description: manifest.description ?? "",
    url: manifest.baseUrl, icon: typeof faviconUrl === "string" ? faviconUrl : undefined, kind: serviceKind, actions: manifest.actions.map(serviceAction) }, manifest };
}
