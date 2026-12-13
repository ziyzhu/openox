import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Value } from "typebox/value";
import type { ServiceManifest } from "@openox/protocol/manifest";
import type { RepositoryPackage } from "@openox/protocol/repository";
import { RepositoryTestAccountsSchema, selectRepositoryTests, validateRepositoryTests, type RepositoryTestAccounts, type RepositoryTestCase, type RepositoryTestResult, type RepositoryTestSelection } from "@openox/protocol/repository-testing";
import { homedir } from "node:os";
import { callProfile } from "./profile-rpc.ts";
import { requireEndpoint } from "./profile-request.ts";
import { VMResultSchema } from "./vm-protocol.ts";
import { C, fail, terminalText, type CliContext } from "./lib.ts";

const runner = String.raw`
const steps = [];
const add = (outcome, detail) => steps.push({ outcome, detail: String(detail ?? "").slice(0, 300) });
const page = await ox.web.browser.newPage({ purpose: "Open test page", url: test.page });
const frame = (await ox.web.browser.frames({ purpose: "Find test frame", pageId: page.pageId })).frames.find(item => item.isMainFrame)?.id;
if (!frame) return [{ outcome: "fail", detail: "no main frame" }];
const call = async (action, input, session) => {
  try { return { value: await ox.service.invoke({ purpose: "Run " + action, name: test.service + ":" + action, frameId: frame, input, ...(session ? { session } : {}) }) }; }
  catch (error) { return { error: String(error?.message ?? error) }; }
};
let session;
if (requiresAuth) {
  const sessions = await call("listSessions", {});
  session = sessions.value?.[0];
  if (sessions.error && /No unique service match|unknown service|not available/i.test(sessions.error)) return [{ outcome: "fail", detail: "service unavailable on this Profile: " + test.service + " (connect or copy the repository first)" }];
  if (!session) return [{ outcome: "signed-out", detail: sessions.error ?? "no signed-in account on " + test.page }];
  const capabilities = (accounts ?? []).find(account => account.service === test.service && account.session === session.id)?.capabilities ?? [];
  const missing = (test.account?.requires ?? []).filter(need => !capabilities.includes(need));
  if (missing.length) return [{ outcome: "no-account", detail: "signed-in account " + session.id + " lacks " + missing.join(", ") + " (record capabilities in the device accounts file)" }];
}
const input = test.input ?? {};
const first = await call(test.action, input, session);
if (first.error) return [{ outcome: /No unique service match/i.test(first.error) ? "fail" : /SIGN_IN|AUTH_REQUIRED|requiresSignIn|session/i.test(first.error) ? "signed-out" : "fail", detail: first.error }];
const value = first.value;
const items = Array.isArray(value?.items) ? value.items : Array.isArray(value) ? value : null;
const checks = test.checks ?? [];
const blank = node => {
  const found = [];
  const walk = (current, path) => {
    if (Array.isArray(current)) return current.forEach((item, index) => walk(item, path + "[" + index + "]"));
    if (!current || typeof current !== "object") return;
    for (const [key, child] of Object.entries(current)) {
      if (["id", "referenceId", "accountKey", "nextCursor"].includes(key) && typeof child === "string" && !child.trim()) found.push(path + "." + key);
      walk(child, path + "." + key);
    }
  };
  walk(node, "output");
  return found;
};
if (checks.includes("nonEmptyIdentifiers")) {
  const empty = blank(value);
  add(empty.length ? "fail" : "pass", empty.length ? "empty identifiers: " + empty.slice(0, 5).join(", ") : "identifiers non-empty");
}
if (checks.includes("uniqueItemIds")) {
  if (!items) add("fail", "output has no items array");
  else { const duplicates = items.length - new Set(items.map(item => item?.id)).size; add(duplicates ? "fail" : "pass", duplicates + " duplicate item ids in " + items.length); }
}
if (checks.includes("paging")) {
  if (!items || items.length < 2) add("skipped", "paging needs at least two items");
  else {
    const small = await call(test.action, { ...input, limit: 1 }, session);
    let next = null, cursor = small.value?.nextCursor, empty = 0;
    while (cursor && empty < 10) {
      next = await call(test.action, { ...input, cursor }, session);
      if (next.error || next.value?.items?.length) break;
      empty++;
      cursor = next.value?.nextCursor;
    }
    const ok = small.value?.items?.length === 1 && small.value.nextCursor && next?.value?.items?.length > 0 && next.value.items[0]?.id !== small.value.items[0]?.id;
    add(ok ? "pass" : "fail", small.error ?? next?.error ?? ("limit=1 returned " + small.value?.items?.length + " items, next item " + (next?.value?.items?.[0]?.id === small.value?.items?.[0]?.id ? "repeated" : next?.value?.items?.length ? "distinct" : "missing") + (empty ? " after " + empty + " empty page(s)" : "")));
  }
}
if (checks.includes("badCursor")) {
  const bad = await call(test.action, { ...input, cursor: "bm90LWEtY3Vyc29y" }, session);
  add(bad.error ? "pass" : "fail", bad.error ?? "accepted an invalid cursor");
}
for (const rejection of test.rejects ?? []) {
  const result = await call(test.action, rejection.input, session);
  add(result.error?.includes(rejection.error) ? "pass" : "fail", result.error ?? "accepted " + JSON.stringify(rejection.input));
}
if (!steps.length) add("pass", items ? items.length + " items" : "completed");
return steps;
`;

function selectionArguments(args: string[]): { selection: RepositoryTestSelection; json: boolean; install: boolean; accounts?: string; rest: string[] } {
  const selection: Required<RepositoryTestSelection> = { services: [], actions: [], cases: [] };
  let json = false;
  let install = false;
  let accounts: string | undefined;
  const rest: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    const value = () => { const next = args[++index]; if (!next) fail(`${argument} requires a value`); return next; };
    if (argument === "--service") selection.services.push(...value().split(","));
    else if (argument === "--action") selection.actions.push(...value().split(","));
    else if (argument === "--case") selection.cases.push(...value().split(","));
    else if (argument === "--json") json = true;
    else if (argument === "--install") install = true;
    else if (argument === "--accounts") accounts = value();
    else rest.push(argument);
  }
  return { selection, json, install, accounts, rest };
}

export async function runRepositoryTests(root: string, repository: RepositoryPackage, args: string[], context: CliContext): Promise<void> {
  const { selection, json, install, accounts: accountsPath } = selectionArguments(args);
  const deviceAccounts = accountsPath ?? process.env.OX_TEST_ACCOUNTS ?? join(homedir(), ".ox", "test-accounts.json");
  let accounts: RepositoryTestAccounts | undefined;
  if (existsSync(deviceAccounts)) {
    const raw = JSON.parse(await readFile(deviceAccounts, "utf8"));
    if (!Value.Check(RepositoryTestAccountsSchema, raw)) fail(`${deviceAccounts} is not a valid test accounts file`);
    accounts = raw as RepositoryTestAccounts;
  } else if (accountsPath) fail(`missing accounts file: ${accountsPath}`);
  if (!context.endpoint) fail("Usage: ox --repository <path> repository test --profile <ws-url> [--install] [--accounts <file>] [--service <id>,...] [--action <id>,...] [--case <name>,...] [--json]");
  const manifests = new Map<string, ServiceManifest>();
  for (const id of repository.services) {
    if (!id.startsWith("web:")) continue;
    manifests.set(id, JSON.parse(await readFile(join(root, "web", id.slice(4), "service.json"), "utf8")) as ServiceManifest);
  }
  const files = repository.tests ?? [];
  if (!files.length) fail("repository.json lists no tests");
  const cases: RepositoryTestCase[] = [];
  for (const relative of files) {
    const path = join(root, relative);
    if (!existsSync(path)) fail(`missing test file: ${relative}`);
    const parsed = validateRepositoryTests(JSON.parse(await readFile(path, "utf8")), manifests);
    if ("errors" in parsed) throw new Error(`${relative}:\n  ${parsed.errors.join("\n  ")}`);
    cases.push(...parsed.cases);
  }
  const selected = selectRepositoryTests(cases, selection);
  if (!selected.length) fail("no test cases match the selection");
  const conversation = String((await requireEndpoint("conversations.new", context, 30000, {})).conversationId);
  if (install) {
    for (const service of [...new Set(selected.map(test => test.service))]) {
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
return await ox.service.validate({ purpose: "Validate " + domain, domain });`;
      const result = await callProfile("vm.eval", { sessionId: conversation, script }, 120000, context.endpoint);
      const validation = (result as { value?: { valid?: boolean; errors?: unknown } }).value;
      if (!validation?.valid) fail(`${service} failed validation on the Profile: ${JSON.stringify(validation?.errors ?? validation)}`);
      if (!json) console.log(`installed  ${service} into the Profile's Local repository`);
    }
  }
  const results: RepositoryTestResult[] = [];
  for (const test of selected) {
    const action = manifests.get(test.service)!.actions.find(candidate => candidate.id === test.action)!;
    const relevant = accounts?.accounts.filter(account => account.service === test.service) ?? [];
    const script = `const test = ${JSON.stringify(test)}; const requiresAuth = ${JSON.stringify(action.requireAuth || Boolean(test.account))}; const accounts = ${JSON.stringify(relevant)};\n${runner}`;
    let steps: { outcome: RepositoryTestResult["outcome"]; detail: string }[];
    try {
      const result = await callProfile("vm.eval", { sessionId: conversation, script }, 240000, context.endpoint);
      if (!Value.Check(VMResultSchema, result) || !Array.isArray(result.value)) throw new Error("invalid runner result");
      steps = result.value as typeof steps;
    } catch (error) {
      steps = [{ outcome: "fail", detail: (error as Error).message }];
    }
    for (const step of steps) results.push({ case: test.name, service: test.service, action: test.action, ...step });
  }
  const counts = results.reduce<Record<string, number>>((all, result) => ({ ...all, [result.outcome]: (all[result.outcome] ?? 0) + 1 }), {});
  if (json) process.stdout.write(`${JSON.stringify({ conversation, counts, results }, null, 2)}\n`);
  else {
    const width = Math.max(...results.map(result => result.case.length));
    for (const result of results) console.log(`${(result.outcome === "fail" ? terminalText("fail", [C.bold]) : result.outcome).padEnd(10)} ${result.case.padEnd(width)}  ${result.detail}`);
    console.log(`\n${Object.entries(counts).map(([outcome, count]) => `${outcome}=${count}`).join(" ")} cases=${selected.length} conversation=${conversation}`);
  }
  if (results.some(result => result.outcome === "fail")) process.exitCode = 1;
}
