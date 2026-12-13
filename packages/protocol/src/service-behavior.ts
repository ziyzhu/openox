import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { Action, JSONSchema, ServiceManifest } from "./manifest.ts";

const StateProbeSchema = Type.Object({
  action: Type.String({ minLength: 1, maxLength: 100 }),
  input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
}, { additionalProperties: false });

const SpecBase = {
  name: Type.String({ minLength: 1, maxLength: 120 }),
  page: Type.String({ pattern: "^https://", maxLength: 2048 }),
  action: Type.String({ minLength: 1, maxLength: 100 }),
  input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  unchanged: Type.Optional(Type.Array(StateProbeSchema, { minItems: 1, maxItems: 4 })),
};

export const ServiceSpecSchema = Type.Union([
  Type.Object({ ...SpecBase, returns: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false }),
  Type.Object({ ...SpecBase, fails: Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,79}$" }) }, { additionalProperties: false }),
]);

export const ServiceSpecFileSchema = Type.Object({
  version: Type.Literal(1),
  specs: Type.Array(ServiceSpecSchema, { minItems: 1, maxItems: 200 }),
}, { additionalProperties: false });

export type ServiceSpec = Static<typeof ServiceSpecSchema>;
export type ServiceSpecFile = Static<typeof ServiceSpecFileSchema>;
export type ServiceSpecOutcome = "pass" | "fail" | "blocked" | "skipped";
export type ServiceSpecResult = { service: string; spec: string; action: string; check: string; outcome: ServiceSpecOutcome; detail: string };
export type ServiceSpecSelection = { services?: string[]; actions?: string[]; specs?: string[] };

export const SERVICE_SPECS_FILE = "specs.json";
const READ_ONLY_PREFIXES = ["list", "get", "search", "check", "read"];

export function isReadOnlyAction(action: Pick<Action, "id" | "requireApproval">): boolean {
  return !action.requireApproval && READ_ONLY_PREFIXES.some(prefix => action.id.startsWith(prefix) && /^[A-Z]/.test(action.id.slice(prefix.length) || "A"));
}

export function isPagedAction(action: Pick<Action, "inputSchema" | "outputSchema">): boolean {
  const input = (action.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  const output = (action.outputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  return "cursor" in input && "limit" in input && "items" in output && "nextCursor" in output;
}

export function isBlockedError(message: string): boolean {
  return /\b[A-Z][A-Z0-9_]*_REQUIRED\b/.test(message) || /requiresSignIn/.test(message);
}

export function validateServiceSpecs(raw: unknown, service: string, manifest: ServiceManifest): ServiceSpecFile | { errors: string[] } {
  if (!Value.Check(ServiceSpecFileSchema, raw)) return { errors: [...Value.Errors(ServiceSpecFileSchema, raw)].slice(0, 10).map(error => `${error.instancePath || "root"}: ${error.message}`) };
  const file = raw as ServiceSpecFile;
  const errors: string[] = [];
  const names = new Set<string>();
  for (const [index, spec] of file.specs.entries()) {
    const at = `${service} specs[${index}] "${spec.name}"`;
    if (names.has(spec.name)) errors.push(`${at}: duplicate spec name`);
    names.add(spec.name);
    const action = manifest.actions.find(candidate => candidate.id === spec.action);
    if (!action) { errors.push(`${at}: no action ${spec.action}`); continue; }
    if (!isReadOnlyAction(action)) errors.push(`${at}: ${spec.action} is not read-only; specs run only list/get/search/check/read actions without approval`);
    try {
      const host = new URL(spec.page).hostname;
      if (host !== manifest.domain && !host.endsWith(`.${manifest.domain}`)) errors.push(`${at}: page must be on ${manifest.domain}`);
    } catch { errors.push(`${at}: page must be an absolute URL`); }
    if ("returns" in spec && typeof (spec.returns as JSONSchema).type !== "string" && !("properties" in spec.returns)) errors.push(`${at}: returns must be a JSON Schema for the action's output`);
    for (const probe of spec.unchanged ?? []) {
      const reader = manifest.actions.find(candidate => candidate.id === probe.action);
      if (!reader) errors.push(`${at}: unchanged probe ${probe.action} is not an action`);
      else if (!isReadOnlyAction(reader)) errors.push(`${at}: unchanged probe ${probe.action} must be read-only`);
    }
  }
  return errors.length ? { errors } : file;
}

export function selectServiceSpecs(specs: { service: string; spec: ServiceSpec }[], selection: ServiceSpecSelection) {
  const normalize = (service: string) => service.includes(":") ? service : `web:${service}`;
  const services = selection.services?.map(normalize);
  return specs.filter(({ service, spec }) =>
    (!services?.length || services.includes(service))
    && (!selection.actions?.length || selection.actions.some(action => action === spec.action || action === `${service}:${spec.action}` || action === `${service.slice(4)}:${spec.action}`))
    && (!selection.specs?.length || selection.specs.includes(spec.name)));
}
