import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { Action, ServiceManifest } from "./manifest.ts";

export const RepositoryTestCheckSchema = Type.Union([
  Type.Literal("nonEmptyIdentifiers"),
  Type.Literal("uniqueItemIds"),
  Type.Literal("paging"),
  Type.Literal("badCursor"),
]);

export const RepositoryTestCaseSchema = Type.Object({
  name: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$" }),
  service: Type.String({ pattern: "^web:[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$" }),
  action: Type.String({ minLength: 1, maxLength: 100 }),
  page: Type.String({ pattern: "^https://", maxLength: 2048 }),
  input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  checks: Type.Optional(Type.Array(RepositoryTestCheckSchema, { maxItems: 8 })),
  account: Type.Optional(Type.Object({
    requires: Type.Array(Type.String({ pattern: "^[a-z][a-z0-9-]{0,39}$" }), { minItems: 1, maxItems: 8 }),
  }, { additionalProperties: false })),
  rejects: Type.Optional(Type.Array(Type.Object({
    input: Type.Record(Type.String(), Type.Unknown()),
    error: Type.String({ minLength: 1, maxLength: 200 }),
  }, { additionalProperties: false }), { maxItems: 8 })),
}, { additionalProperties: false });

export const RepositoryTestFileSchema = Type.Object({
  version: Type.Literal(1),
  cases: Type.Array(RepositoryTestCaseSchema, { maxItems: 500 }),
}, { additionalProperties: false });

export type RepositoryTestCheck = Static<typeof RepositoryTestCheckSchema>;
export type RepositoryTestCase = Static<typeof RepositoryTestCaseSchema>;
export type RepositoryTestFile = Static<typeof RepositoryTestFileSchema>;
export type RepositoryTestOutcome = "pass" | "fail" | "signed-out" | "skipped" | "no-account";

export const RepositoryTestAccountsSchema = Type.Object({
  version: Type.Literal(1),
  accounts: Type.Array(Type.Object({
    service: Type.String({ pattern: "^web:[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$" }),
    session: Type.String({ minLength: 1, maxLength: 200 }),
    capabilities: Type.Array(Type.String({ pattern: "^[a-z][a-z0-9-]{0,39}$" }), { maxItems: 16 }),
  }, { additionalProperties: false }), { maxItems: 200 }),
}, { additionalProperties: false });
export type RepositoryTestAccounts = Static<typeof RepositoryTestAccountsSchema>;

export function accountCapabilities(accounts: RepositoryTestAccounts | undefined, service: string, sessionID: string): string[] {
  return accounts?.accounts.find(account => account.service === service && account.session === sessionID)?.capabilities ?? [];
}
export type RepositoryTestResult = { case: string; service: string; action: string; outcome: RepositoryTestOutcome; detail: string };

const READ_ONLY_PREFIXES = ["list", "get", "search", "check", "read"];

export function isReadOnlyAction(action: Pick<Action, "id" | "requireApproval">): boolean {
  return !action.requireApproval && READ_ONLY_PREFIXES.some(prefix => action.id.startsWith(prefix) && /^[A-Z]/.test(action.id.slice(prefix.length) || "A"));
}

export function validateRepositoryTests(raw: unknown, manifests: Map<string, ServiceManifest>): RepositoryTestFile | { errors: string[] } {
  if (!Value.Check(RepositoryTestFileSchema, raw)) return { errors: [...Value.Errors(RepositoryTestFileSchema, raw)].slice(0, 10).map(error => `${error.instancePath || "root"}: ${error.message}`) };
  const file = raw as RepositoryTestFile;
  const errors: string[] = [];
  const names = new Set<string>();
  for (const [index, test] of file.cases.entries()) {
    const at = `cases[${index}] ${test.name}`;
    if (names.has(test.name)) errors.push(`${at}: duplicate case name`);
    names.add(test.name);
    const manifest = manifests.get(test.service);
    if (!manifest) { errors.push(`${at}: ${test.service} is not a web service in this repository`); continue; }
    const action = manifest.actions.find(candidate => candidate.id === test.action);
    if (!action) { errors.push(`${at}: ${test.service} has no action ${test.action}`); continue; }
    if (!isReadOnlyAction(action)) errors.push(`${at}: ${test.action} is not read-only; live tests run only list/get/search/check/read actions without approval`);
    try {
      const host = new URL(test.page).hostname;
      if (host !== manifest.domain && !host.endsWith(`.${manifest.domain}`)) errors.push(`${at}: page must be on ${manifest.domain}`);
    } catch { errors.push(`${at}: page must be an absolute URL`); }
  }
  return errors.length ? { errors } : file;
}

export type RepositoryTestSelection = { services?: string[]; actions?: string[]; cases?: string[] };

export function selectRepositoryTests(cases: RepositoryTestCase[], selection: RepositoryTestSelection): RepositoryTestCase[] {
  const normalize = (service: string) => service.includes(":") ? service : `web:${service}`;
  const services = selection.services?.map(normalize);
  return cases.filter(test =>
    (!services?.length || services.includes(test.service))
    && (!selection.actions?.length || selection.actions.some(action => action === test.action || action === `${test.service}:${test.action}` || action === `${test.service.slice(4)}:${test.action}`))
    && (!selection.cases?.length || selection.cases.includes(test.name)));
}
