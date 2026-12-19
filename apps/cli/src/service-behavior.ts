import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Value } from "typebox/value";
import { validateAgainstSchema, type JSONSchema, type ServiceManifest } from "@openox/protocol/manifest";
import type { RepositoryPackage } from "@openox/protocol/repository";
import { SERVICE_SPECS_FILE, isBlockedError, isPagedAction, selectServiceSpecs, validateServiceSpecs, type ServiceSpec, type ServiceSpecResult, type ServiceSpecSelection } from "@openox/protocol/service-behavior";
import { callProfile } from "./profile-rpc.ts";
import { requireEndpoint } from "./profile-request.ts";
import { VMResultSchema } from "./vm-protocol.ts";
import { C, fail, terminalText, type CliContext } from "./lib.ts";

const runner = String.raw`
const page = await ox.web.browser.newPage({ purpose: "Open spec page", url: spec.page });
const frame = (await ox.web.browser.frames({ purpose: "Find spec frame", pageId: page.pageId })).frames.find(item => item.isMainFrame)?.id;
if (!frame) return { error: "no main frame" };
const call = async (action, input, session) => {
  try { return { value: await ox.service.invoke({ purpose: "Run " + action, name: service + ":" + action, frameId: frame, input, ...(session ? { session } : {}) }) }; }
  catch (error) { return { error: String(error?.message ?? error) }; }
};
let session;
if (requiresAuth) {
  const sessions = await call("listSessions", {});
  if (sessions.error && /No unique service match|unknown service/i.test(sessions.error)) return { unavailable: sessions.error };
  session = sessions.value?.[0];
  if (!session) return { signedOut: sessions.error ?? "no signed-in account on " + spec.page };
}
const input = spec.input ?? {};
const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
const probe = async () => Promise.all((spec.unchanged ?? []).map(async item => { const read = await call(item.action, item.input ?? {}, session); return read.error ? { error: read.error } : { value: canonical(read.value) }; }));
const before = await probe();
const result = await call(spec.action, input, session);
const after = await probe();
const out = { result, state: (spec.unchanged ?? []).map((item, index) => ({ action: item.action, before: before[index], after: after[index] })) };
if (paged && !result.error && Array.isArray(result.value?.items)) {
  const items = result.value.items;
  out.duplicates = items.length - new Set(items.map(item => item?.id)).size;
  const bad = await call(spec.action, { ...input, cursor: "bm90LWEtY3Vyc29y" }, session);
  out.badCursor = bad.error ?? null;
  if (items.length >= 2) {
    const first = await call(spec.action, { ...input, limit: 1 }, session);
    let next = null, cursor = first.value?.nextCursor, empty = 0;
    while (cursor && empty < 10) {
      next = await call(spec.action, { ...input, cursor }, session);
      if (next.error || next.value?.items?.length) break;
      empty++; cursor = next.value?.nextCursor;
    }
    out.paging = { first: first.value?.items?.map(item => item?.id) ?? null, next: next?.value?.items?.map(item => item?.id) ?? null, error: first.error ?? next?.error ?? null, empty };
  }
}
return out;
`;

function selectionArguments(args: string[]) {
  const selection: Required<ServiceSpecSelection> = { services: [], actions: [], specs: [] };
  let json = false;
  let install = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    const value = () => { const next = args[++index]; if (!next) fail(`${argument} requires a value`); return next!; };
    if (argument === "--service") selection.services.push(...value().split(","));
    else if (argument === "--action") selection.actions.push(...value().split(","));
    else if (argument === "--spec") selection.specs.push(...value().split(","));
    else if (argument === "--json") json = true;
    else if (argument === "--install") install = true;
  }
  return { selection, json, install };
}

export async function readServiceSpecs(root: string, repository: RepositoryPackage): Promise<{ manifests: Map<string, ServiceManifest>; specs: { service: string; spec: ServiceSpec }[] }> {
  const manifests = new Map<string, ServiceManifest>();
  const specs: { service: string; spec: ServiceSpec }[] = [];
  for (const id of repository.services) {
    if (!id.startsWith("web:")) continue;
    const directory = join(root, "web", id.slice(4));
    const manifest = JSON.parse(await readFile(join(directory, "service.json"), "utf8")) as ServiceManifest;
    manifests.set(id, manifest);
    const path = join(directory, SERVICE_SPECS_FILE);
    if (!existsSync(path)) continue;
    const parsed = validateServiceSpecs(JSON.parse(await readFile(path, "utf8")), id, manifest);
    if ("errors" in parsed) throw new Error(`${id}/${SERVICE_SPECS_FILE}:\n  ${parsed.errors.join("\n  ")}`);
    specs.push(...parsed.specs.map(spec => ({ service: id, spec })));
  }
  return { manifests, specs };
}

type Observation = {
  error?: string; unavailable?: string; signedOut?: string;
  result?: { value?: unknown; error?: string };
  duplicates?: number; badCursor?: string | null;
  paging?: { first: string[] | null; next: string[] | null; error: string | null; empty: number };
  state?: { action: string; before: { value?: string; error?: string }; after: { value?: string; error?: string } }[];
};

function judge(service: string, spec: ServiceSpec, manifest: ServiceManifest, observed: Observation): ServiceSpecResult[] {
  const row = (check: string, outcome: ServiceSpecResult["outcome"], detail: string): ServiceSpecResult => ({ service, spec: spec.name, action: spec.action, check, outcome, detail: detail.slice(0, 300) });
  if (observed.error) return [row("run", "fail", observed.error)];
  if (observed.unavailable) return [row("run", "fail", `service unavailable on this Profile (connect it or use --install): ${observed.unavailable}`)];
  if (observed.signedOut) return [row("run", "blocked", isBlockedError(observed.signedOut) ? observed.signedOut : `signed out: ${observed.signedOut}`)];
  const result = observed.result ?? {};
  const rows: ServiceSpecResult[] = [];
  for (const state of observed.state ?? []) {
    const failed = state.before.error ?? state.after.error;
    if (failed) rows.push(row(`unchanged ${state.action}`, isBlockedError(failed) ? "blocked" : "fail", `could not read state: ${failed}`));
    else rows.push(row(`unchanged ${state.action}`, state.before.value === state.after.value ? "pass" : "fail", state.before.value === state.after.value ? "state unchanged" : `state changed: ${state.before.value?.slice(0, 120)} -> ${state.after.value?.slice(0, 120)}`));
  }
  if ("fails" in spec) {
    if (!result.error) rows.push(row("fails", "fail", `expected ${spec.fails}, but the action succeeded`));
    else rows.push(row("fails", result.error.includes(spec.fails) ? "pass" : "fail", result.error));
    return rows;
  }
  if (result.error) return [...rows, row("returns", isBlockedError(result.error) ? "blocked" : "fail", result.error)];
  const verdict = validateAgainstSchema(spec.returns as JSONSchema, result.value, manifest.$defs as Record<string, JSONSchema> | undefined);
  rows.push(row("returns", verdict.ok ? "pass" : "fail", verdict.ok ? "output matches" : verdict.errors.join("; ")));
  const action = manifest.actions.find(candidate => candidate.id === spec.action)!;
  if (isPagedAction(action) && Array.isArray((result.value as { items?: unknown[] })?.items)) {
    rows.push(row("unique ids", observed.duplicates ? "fail" : "pass", `${observed.duplicates ?? 0} duplicate item ids`));
    rows.push(row("bad cursor", observed.badCursor ? "pass" : "fail", observed.badCursor ?? "accepted an invalid cursor"));
    const paging = observed.paging;
    if (!paging) rows.push(row("paging", "skipped", "needs at least two items"));
    else {
      const ok = !paging.error && paging.first?.length === 1 && !!paging.next?.length && paging.next[0] !== paging.first[0];
      rows.push(row("paging", ok ? "pass" : "fail", paging.error ?? `limit 1 then next page: ${paging.next?.length ? (paging.next[0] === paging.first?.[0] ? "repeated item" : "distinct item") : "missing"}${paging.empty ? ` after ${paging.empty} empty page(s)` : ""}`));
    }
  }
  return rows;
}

export async function runServiceSpecs(root: string, repository: RepositoryPackage, args: string[], context: CliContext): Promise<void> {
  const { selection, json, install } = selectionArguments(args);
  if (!context.endpoint) fail("Usage: ox --profile <ws-url> --repository <path> repository test [--install] [--service <id>,...] [--action <id>,...] [--spec <name>,...] [--json]");
  const { manifests, specs } = await readServiceSpecs(root, repository);
  if (!specs.length) fail(`no service has a ${SERVICE_SPECS_FILE}`);
  const selected = selectServiceSpecs(specs, selection);
  if (!selected.length) fail("no specs match the selection");
  const conversation = String((await requireEndpoint("conversations.new", context, 30000, {})).conversationId);
  if (install) {
    for (const service of [...new Set(selected.map(item => item.service))]) {
      const domain = service.slice(4);
      const files: Record<string, string> = {};
      for (const name of ["service.json", "actions.js", "frames.json"]) {
        const path = join(root, "web", domain, name);
        if (existsSync(path)) files[name] = await readFile(path, "utf8");
      }
      const script = `const files = ${JSON.stringify(files)}, domain = ${JSON.stringify(domain)}, id = ${JSON.stringify(service)};
for (const [name, content] of Object.entries(files)) await ox.fs.write({ purpose: "Install " + domain + " " + name, path: "repositories/local/web/" + domain + "/" + name, content });
const path = "repositories/local/repository.json";
const local = JSON.parse(await ox.fs.read({ purpose: "Read Local manifest", path }));
if (!local.services.includes(id)) { local.services.push(id); await ox.fs.write({ purpose: "Register " + domain, path, content: JSON.stringify(local, null, 2) + "\\n" }); }
const [conflict] = (await ox.repository.conflicts({ purpose: "Check " + domain + " sources", service: id })).conflicts;
if (conflict && conflict.selectedRepository !== "local") await ox.repository.resolve({ purpose: "Select the installed " + domain, service: id, repository: "local" });
return await ox.service.validate({ purpose: "Validate " + domain, domain });`;
      const result = await callProfile("vm.eval", { sessionId: conversation, script }, 120000, context.endpoint);
      const validation = (result as { value?: { valid?: boolean; errors?: unknown } }).value;
      if (!validation?.valid) fail(`${service} failed validation on the Profile: ${JSON.stringify(validation?.errors ?? validation)}`);
      if (!json) console.log(`installed  ${service} into the Profile's Local repository`);
    }
  }
  const results: ServiceSpecResult[] = [];
  for (const { service, spec } of selected) {
    const manifest = manifests.get(service)!;
    const action = manifest.actions.find(candidate => candidate.id === spec.action)!;
    const script = `const spec = ${JSON.stringify(spec)}, service = ${JSON.stringify(service)}, requiresAuth = ${JSON.stringify(action.requireAuth)}, paged = ${JSON.stringify("returns" in spec && isPagedAction(action))};\n${runner}`;
    let observed: Observation;
    try {
      const response = await callProfile("vm.eval", { sessionId: conversation, script }, 240000, context.endpoint);
      if (!Value.Check(VMResultSchema, response) || !response.value || typeof response.value !== "object") throw new Error("invalid runner result");
      observed = response.value as Observation;
    } catch (error) {
      observed = { error: (error as Error).message };
    }
    results.push(...judge(service, spec, manifest, observed));
  }
  const counts = results.reduce<Record<string, number>>((all, result) => ({ ...all, [result.outcome]: (all[result.outcome] ?? 0) + 1 }), {});
  if (json) process.stdout.write(`${JSON.stringify({ conversation, counts, results }, null, 2)}\n`);
  else {
    const width = Math.max(...results.map(result => result.spec.length));
    for (const result of results) console.log(`${(result.outcome === "fail" ? terminalText("fail", [C.bold]) : result.outcome).padEnd(8)} ${result.spec.padEnd(width)}  ${result.check.padEnd(10)} ${result.detail}`);
    console.log(`\n${Object.entries(counts).map(([outcome, count]) => `${outcome}=${count}`).join(" ")} specs=${selected.length} conversation=${conversation}`);
  }
  if (results.some(result => result.outcome === "fail")) process.exitCode = 1;
}
