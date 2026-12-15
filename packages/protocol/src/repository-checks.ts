import type { Action, ServiceManifest } from "./manifest.ts";
import type { RepositoryPackage } from "./repository.ts";

export type RepositoryCheckService = { id: string; directory: string; manifest: ServiceManifest };
export type RepositoryCheckContext = { root: string; repository: RepositoryPackage; services: RepositoryCheckService[] };
export type RepositoryProblem = { service?: string; path: string; message: string; severity?: "error" | "warning" };
export type RepositoryCheck = (context: RepositoryCheckContext) => RepositoryProblem[] | Promise<RepositoryProblem[]>;

const IDENTIFIER_PROPERTIES = new Set(["id", "referenceId", "accountKey", "nextCursor"]);

function identifierProblems(schema: unknown, path: string, found: RepositoryProblem[], service: string): RepositoryProblem[] {
  if (!schema || typeof schema !== "object") return found;
  const object = schema as Record<string, unknown>;
  const properties = object.properties as Record<string, unknown> | undefined;
  for (const [name, property] of Object.entries(properties ?? {})) {
    if (!IDENTIFIER_PROPERTIES.has(name) || !property || typeof property !== "object") continue;
    const variants = (property as { anyOf?: unknown[]; oneOf?: unknown[] }).anyOf ?? (property as { oneOf?: unknown[] }).oneOf ?? [property];
    for (const variant of variants as { type?: unknown; minLength?: number; pattern?: string; enum?: unknown[]; const?: unknown }[]) {
      const types = Array.isArray(variant?.type) ? variant.type : [variant?.type];
      const constrained = (variant.minLength ?? 0) >= 1 || variant.enum !== undefined || variant.const !== undefined
        || (typeof variant.pattern === "string" && !new RegExp(variant.pattern, "u").test(""));
      if (types.includes("string") && !constrained) {
        found.push({ service, path: `${path}.properties.${name}`, message: "identifier strings should declare minLength >= 1", severity: "warning" });
      }
    }
  }
  for (const [key, value] of Object.entries(object)) {
    if (Array.isArray(value)) value.forEach((item, index) => identifierProblems(item, `${path}.${key}[${index}]`, found, service));
    else if (value && typeof value === "object") identifierProblems(value, `${path}.${key}`, found, service);
  }
  return found;
}

export const baseRepositoryChecks: Record<string, RepositoryCheck> = {
  nonEmptyIdentifiers: ({ services }) => services.flatMap(({ id, manifest }) => manifest.actions.flatMap((action: Action, index: number) =>
    action.id === "listSessions" ? [] : identifierProblems(action.outputSchema, `actions[${index}].outputSchema`, [], id))),
  webLoginDeclaresMethods: ({ services }) => services.flatMap(({ id, manifest }) =>
    manifest.kind !== "api" && manifest.actions.some(action => action.id === "login") && !(Array.isArray(manifest.auth) && manifest.auth.length)
      ? [{ service: id, path: "auth", message: "declare the observed sign-in methods (password, code, passkey, or provider) so ox.service.login can pick one", severity: "warning" as const }]
      : []),
  authenticatedWritesRequireAuth: ({ services }) => services.flatMap(({ id, manifest }) => {
    if (manifest.kind === "api" || !manifest.actions.some(action => action.id === "listSessions")) return [];
    return manifest.actions.flatMap((action: Action, index: number) => action.requireApproval && !action.requireAuth
      ? [{ service: id, path: `actions[${index}]`, message: `"${action.id}" requires approval but not authentication; approved writes on a signed-in website should run with a selected account`, severity: "warning" as const }]
      : []);
  }),
};

export async function runRepositoryChecks(context: RepositoryCheckContext, extensions: Record<string, RepositoryCheck> = {}): Promise<{ check: string; problems: RepositoryProblem[] }[]> {
  const results: { check: string; problems: RepositoryProblem[] }[] = [];
  for (const [check, run] of Object.entries({ ...baseRepositoryChecks, ...extensions })) {
    results.push({ check, problems: await run(context) });
  }
  return results;
}
