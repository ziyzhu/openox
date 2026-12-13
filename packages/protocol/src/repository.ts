import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { isReservedRepositorySkillName } from "./skills.ts";

export const REPOSITORY_VERSIONS = [3] as const;

const RepositoryServiceSchema = Type.String({
  minLength: 5,
  maxLength: 253,
  pattern: "^(?:web|api|ios|mcp):[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$",
});

export const RepositoryPackageSchema = Type.Object({
  version: Type.Literal(REPOSITORY_VERSIONS[0]),
  name: Type.String({ minLength: 1, maxLength: 100 }),
  contentHash: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
  services: Type.Array(RepositoryServiceSchema, { maxItems: 256 }),
  skills: Type.Array(Type.String({ pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 100 }), { maxItems: 256 }),
  validators: Type.Optional(Type.Array(Type.String({ pattern: "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[A-Za-z0-9._/-]+\\.m?[jt]s$", maxLength: 200 }), { maxItems: 16 })),
}, {
  additionalProperties: false,
  $id: "https://openox.ai/schemas/repository-v3.json",
});

export type RepositoryPackage = Static<typeof RepositoryPackageSchema>;
export type RepositoryService = Static<typeof RepositoryServiceSchema>;
export type RepositoryServiceKind = "web" | "api" | "ios" | "mcp";

export function repositoryServiceKind(id: string): RepositoryServiceKind {
  return id.slice(0, id.indexOf(":")) as RepositoryServiceKind;
}

export function repositoryServiceIdentity(id: string): string {
  return id.slice(id.indexOf(":") + 1);
}

export function repositoryServicePath(id: string): string {
  return `${repositoryServiceKind(id)}/${repositoryServiceIdentity(id)}`;
}

export function qualifiedRepositoryServiceID(kind: RepositoryServiceKind, identity: string): string {
  return kind === "ios" && identity.startsWith("ios:") ? identity : `${kind}:${identity}`;
}

export function validateRepositoryPackage(raw: unknown, source: "built-in" | "external" = "external"): RepositoryPackage | { error: string } {
  const version = (raw as { version?: unknown } | null)?.version;
  if (version === undefined) return { error: `repository.json has no version; set "version": ${REPOSITORY_VERSIONS[0]}` };
  if (!REPOSITORY_VERSIONS.includes(version as never)) {
    return { error: `repository.json version ${JSON.stringify(version)} is not supported; supported: ${REPOSITORY_VERSIONS.join(", ")}` };
  }
  if (!Value.Check(RepositoryPackageSchema, raw)) {
    const issue = [...Value.Errors(RepositoryPackageSchema, raw)].find(error => error.keyword !== "boolean");
    return { error: `invalid repository.json${issue ? ` at ${issue.instancePath || "/"}: ${issue.message}` : ""}` };
  }
  const repository = raw as RepositoryPackage;
  const identities = new Set<string>();
  for (const service of repository.services) {
    const identity = repositoryServiceIdentity(service);
    if (identities.has(identity)) return { error: `duplicate service ${identity}` };
    identities.add(identity);
  }
  if (new Set(repository.skills).size !== repository.skills.length) return { error: "duplicate skill name" };
  if (repository.skills.some(name => isReservedRepositorySkillName(name, source))) return { error: "reserved system skill name" };
  return repository;
}
