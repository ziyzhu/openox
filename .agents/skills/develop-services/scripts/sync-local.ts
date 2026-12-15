import { mkdtemp, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, run } from "../../../lib.ts";
import { scriptFindings } from "../../build/scripts/source-policy-check.ts";

const { values } = parseArgs({
  options: {
    profile: { type: "string" },
    conversation: { type: "string" },
    out: { type: "string" },
    from: { type: "string" },
    apply: { type: "boolean", default: false },
    delete: { type: "boolean", default: false },
  },
});
if (!values.profile || (values.from && values.delete)) {
  console.error("Usage: bun sync-local.ts --profile <ws-url> [--conversation <id>] [--out <dir> | --from <previous-out>] [--apply] [--delete]");
  process.exit(1);
}
const profile = values.profile;
const BUNDLE = "apps/shared/Resources/OxServices.bundle";
const KINDS = ["web", "api", "mcp"] as const;
const out = values.from ?? values.out ?? await mkdtemp(join(tmpdir(), "ox-sync-local-"));

type Verdict = "redundant" | "stale" | "synced" | "replace" | "merge" | "conflict" | "broken" | "localOnly";
type Row = { kind: string; domain: string; verdict: Verdict; notes: string[]; files: Record<string, Buffer>; merged: Record<string, string> };
type VmError = { code: string; message: string };

async function vm(fn: string, args: Record<string, unknown>): Promise<unknown> {
  const cmd = ["ox", "--profile", profile, ...(values.conversation ? ["--conversation", values.conversation] : []), "vm", "call", fn, "--args", JSON.stringify(args), "--json"];
  for (let attempt = 1; ; attempt++) {
    const { code, stdout, stderr } = await run(cmd, { capture: true, allowFailure: true });
    if (code === 0) return (JSON.parse(stdout) as { value: unknown }).value;
    const structured = stderr.match(/error: (\{.*\})/is);
    if (structured) throw JSON.parse(structured[1]!) as VmError;
    if (attempt === 5) throw new Error(`${fn} failed after retries: ${stderr.trim() || stdout.trim()}`);
    await Bun.sleep(2000 * attempt);
  }
}

async function list(path: string): Promise<string[]> {
  const entries: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const text = await vm("ox.fs.ls", { purpose: "Export services", path, limit: 100, ...(cursor ? { cursor } : {}) }) as string;
    const next = text.match(/\[Continue with cursor: (".*")\]\s*$/s);
    entries.push(...text.replace(/\n*\[Results incomplete\.\][\s\S]*$/, "").split("\n").filter(Boolean));
    if (!next) return entries;
    cursor = JSON.parse(next[1]!) as string;
  }
  throw new Error(`listing did not finish: ${path}`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await vm("ox.fs.stat", { purpose: "Export services", path });
    return true;
  } catch (error) {
    if ((error as VmError).code === "operation_failed" || (error as VmError).code === "not_found") return false;
    throw error;
  }
}

async function readExact(path: string): Promise<Buffer> {
  const { size } = await vm("ox.fs.stat", { purpose: "Export services", path }) as { size: number };
  const chunks: Buffer[] = [];
  let offset = 0;
  while (true) {
    const page = await vm("ox.fs.read", { purpose: "Export services", path, byteOffset: offset });
    if (typeof page !== "string") throw new Error(`not a text file: ${path}`);
    const more = page.match(/\[More bytes in file\. Use byteOffset=(\d+) to continue\.\]\s*$/);
    const next = more ? Number(more[1]) : size;
    chunks.push(Buffer.from(more ? page.slice(0, more.index) : page).subarray(0, next - offset));
    offset = next;
    if (!more) break;
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length !== size) throw new Error(`size mismatch ${path}: read ${bytes.length}, expected ${size}`);
  return bytes;
}

async function exportService(repo: string, kind: string, domain: string): Promise<Record<string, Buffer>> {
  const files: Record<string, Buffer> = {};
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await list(`repositories/${repo}/${kind}/${domain}${relative}`)) {
      const path = `${relative}/${entry.replace(/\/$/, "")}`;
      if (entry.endsWith("/")) { await walk(path); continue; }
      const bytes = await readExact(`repositories/${repo}/${kind}/${domain}${path}`);
      files[path.slice(1)] = bytes;
      const target = join(out, repo, kind, domain, path);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, bytes);
    }
  };
  await walk("");
  return files;
}

function stripLocator(source: string): string {
  if (!source.startsWith("function createEmbeddedAutomation(")) return source;
  const end = source.search(/\n\}\n/);
  return end < 0 ? source : source.slice(end + 3);
}

function stripComments(path: string, source: string): string {
  const { comments } = scriptFindings(path, source);
  let result = source;
  for (const [start, end] of [...comments].reverse()) result = result.slice(0, start) + result.slice(end);
  return result.split("\n").filter((line, index) => line.trim() !== "" || source.split("\n")[index]?.trim() === "").join("\n");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function normalize(path: string, text: string): string {
  if (path.endsWith(".json")) {
    try {
      const { faviconUrl: _icon, auth: _auth, ...rest } = JSON.parse(text) as Record<string, unknown>;
      return canonical(rest);
    } catch {
      return text;
    }
  }
  if (path.endsWith(".js")) return stripComments(path, stripLocator(text)).split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
  return text.trimEnd();
}

const historyCache = new Map<string, { commit: string; text: string }[]>();
async function history(path: string): Promise<{ commit: string; text: string }[]> {
  const cached = historyCache.get(path);
  if (cached) return cached;
  const { stdout } = await run(["git", "log", "--format=%H", "-n", "60", "--", path], { capture: true });
  const versions = [];
  for (const commit of stdout.split("\n").filter(Boolean)) {
    const shown = await run(["git", "show", `${commit}:${path}`], { capture: true, allowFailure: true });
    if (shown.code === 0) versions.push({ commit, text: shown.stdout });
  }
  historyCache.set(path, versions);
  return versions;
}

async function lineDistance(a: string, b: string): Promise<number> {
  const dir = await mkdtemp(join(tmpdir(), "ox-distance-"));
  await Promise.all([writeFile(join(dir, "a"), stripLocator(a)), writeFile(join(dir, "b"), stripLocator(b))]);
  const { stdout } = await run(["git", "diff", "--no-index", "--numstat", join(dir, "a"), join(dir, "b")], { capture: true, allowFailure: true });
  const [added = "0", removed = "0"] = stdout.trim().split(/\s+/);
  return Number(added) + Number(removed);
}

function actionIds(text: string | undefined): string[] {
  try {
    return ((JSON.parse(text ?? "{}") as { actions?: { id: string }[] }).actions ?? []).map((action) => action.id);
  } catch {
    return [];
  }
}

function withBundleIdentity(local: string, checkout: string): string {
  const manifest = JSON.parse(local) as Record<string, unknown>;
  const builtIn = JSON.parse(checkout) as Record<string, unknown>;
  const iconChanged = Boolean(builtIn.faviconUrl) && manifest.faviconUrl !== builtIn.faviconUrl;
  const authMissing = Boolean(builtIn.auth) && !manifest.auth;
  if (!iconChanged && !authMissing) return local;
  if (iconChanged) manifest.faviconUrl = builtIn.faviconUrl;
  if (authMissing) manifest.auth = builtIn.auth;
  const text = /\n {2}"/.test(local) ? JSON.stringify(manifest, null, 2) : JSON.stringify(manifest);
  return local.endsWith("\n") ? `${text}\n` : text;
}

async function mergeFile(path: string, current: string, base: string, local: string): Promise<{ text: string; conflicts: number }> {
  const dir = await mkdtemp(join(tmpdir(), "ox-merge-"));
  await Promise.all([writeFile(join(dir, "current"), current), writeFile(join(dir, "base"), base), writeFile(join(dir, "local"), local)]);
  const { code, stdout } = await run(["git", "merge-file", "-p", "-L", "bundle", "-L", "base", "-L", "local", join(dir, "current"), join(dir, "base"), join(dir, "local")], { capture: true, allowFailure: true });
  if (code < 0 || code > 127) throw new Error(`git merge-file failed for ${path}`);
  return { text: stdout, conflicts: code };
}

async function classify(kind: string, domain: string, local: Record<string, Buffer>, device: Record<string, Buffer> | null, loaded: Set<string>, errors: string[]): Promise<Row> {
  const row: Row = { kind, domain, verdict: "localOnly", notes: [], files: local, merged: {} };
  if (!loaded.has(domain)) { row.verdict = "broken"; row.notes.push("not loaded on device"); }
  const failing = errors.filter((message) => message.includes(domain));
  if (failing.length) { row.verdict = "broken"; row.notes.push(`${failing.length} service errors in device logs`); }
  const checkoutDir = join(ROOT, BUNDLE, kind, domain);
  if (!existsSync(checkoutDir)) {
    if (row.verdict !== "broken") row.notes.push(actionIds(local["service.json"]?.toString()).join(", "));
    return row;
  }
  const checkoutFiles = (await readdir(checkoutDir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(checkoutDir.length + 1));
  const paths = new Set([...Object.keys(local), ...checkoutFiles]);
  const states: Verdict[] = [];
  for (const path of [...paths].sort()) {
    const localText = local[path]?.toString();
    const deviceText = device?.[path]?.toString();
    const repoPath = `${BUNDLE}/${kind}/${domain}/${path}`;
    const current = existsSync(join(ROOT, repoPath)) ? await readFile(join(ROOT, repoPath), "utf8") : undefined;
    if (localText === undefined) { row.notes.push(`${path} only in bundle`); states.push("stale"); continue; }
    if (current === undefined) { row.notes.push(`+${path}`); row.merged[path] = localText; states.push("replace"); continue; }
    const normalized = normalize(path, localText);
    if (deviceText !== undefined && normalized === normalize(path, deviceText)) { states.push("redundant"); continue; }
    if (normalized === normalize(path, current)) { states.push("synced"); continue; }
    const versions = await history(repoPath);
    const localIndex = versions.findIndex((version) => normalize(path, version.text) === normalized);
    const deviceIndex = deviceText === undefined ? -1 : versions.findIndex((version) => normalize(path, version.text) === normalize(path, deviceText));
    if (localIndex >= 0 && deviceIndex >= 0 && deviceIndex <= localIndex) { row.notes.push(`${path} older than built-in`); states.push("stale"); continue; }
    const prepared = path === "service.json" ? withBundleIdentity(localText, current) : localText;
    let base = { commit: "", text: current, distance: Infinity };
    for (const version of versions) {
      const distance = await lineDistance(version.text, localText);
      if (distance < base.distance) base = { ...version, distance };
    }
    if (base.text === current) {
      row.merged[path] = prepared;
      states.push("replace");
    } else {
      const basePrepared = path === "service.json" ? withBundleIdentity(base.text, current) : base.text;
      const { text, conflicts } = await mergeFile(path, current, basePrepared, prepared);
      row.merged[path] = text;
      states.push(conflicts ? "conflict" : "merge");
      row.notes.push(`${path} merged from ${base.commit.slice(0, 8)}${conflicts ? ` with ${conflicts} conflicts` : ""}`);
    }
    if (path === "service.json") {
      const before = actionIds(current), after = actionIds(row.merged[path]);
      const added = after.filter((id) => !before.includes(id)), removed = before.filter((id) => !after.includes(id));
      if (added.length) row.notes.push(`+${added.join(", +")}`);
      if (removed.length) row.notes.push(`-${removed.join(", -")}`);
    }
    if (path.endsWith(".js") && scriptFindings(path, row.merged[path]!).comments.length) {
      row.merged[path] = stripComments(path, row.merged[path]!);
      row.notes.push(`${path} comments removed`);
    }
  }
  if (row.verdict === "broken") return row;
  const order: Verdict[] = ["conflict", "merge", "replace", "synced", "stale", "redundant"];
  row.verdict = order.find((verdict) => states.includes(verdict)) ?? "redundant";
  if (row.verdict === "synced") row.notes.push("checkout already has it; delete after the device ships this bundle");
  if (!["replace", "merge", "conflict"].includes(row.verdict)) row.merged = {};
  return row;
}

type Device = { loaded: string[]; serviceErrors: string[] };
async function readDevice(): Promise<Device> {
  if (values.from) return JSON.parse(await readFile(join(out, "device.json"), "utf8")) as Device;
  const loaded = (JSON.parse((await run(["ox", "--profile", profile, "service", "list", "--json"], { capture: true })).stdout) as { domain: string }[]).map((service) => service.domain);
  const logs = await run(["ox", "--profile", profile, "profile", "logs", "--level", "error", "--json", "--limit", "2000"], { capture: true, allowFailure: true });
  const serviceErrors = logs.code === 0
    ? (JSON.parse(logs.stdout) as { message: string }[]).map((entry) => entry.message).filter((message) => /ServiceManager\.listServices invalid|Service\.dispatcher unavailable|installation=missing|handler/i.test(message))
    : [];
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "device.json"), JSON.stringify({ loaded, serviceErrors }));
  return { loaded, serviceErrors };
}

async function readExported(repo: string, kind: string, domain: string): Promise<Record<string, Buffer> | null> {
  const dir = join(out, repo, kind, domain);
  if (!existsSync(dir)) return null;
  const files: Record<string, Buffer> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files[join(entry.parentPath, entry.name).slice(dir.length + 1)] = await readFile(join(entry.parentPath, entry.name));
  }
  return files;
}

async function localServices(): Promise<[string, string][]> {
  const services: [string, string][] = [];
  for (const kind of KINDS) {
    const names = values.from
      ? (existsSync(join(out, "local", kind)) ? await readdir(join(out, "local", kind)) : [])
      : (await exists(`repositories/local/${kind}`) ? (await list(`repositories/local/${kind}`)).filter((entry) => entry.endsWith("/")).map((entry) => entry.slice(0, -1)) : []);
    services.push(...names.map((name): [string, string] => [kind, name]));
  }
  return services;
}

const device = await readDevice();
const loaded = new Set(device.loaded);
const rows: Row[] = [];
for (const [kind, domain] of await localServices()) {
  const local = values.from ? (await readExported("local", kind, domain))! : await exportService("local", kind, domain);
  const builtIn = values.from
    ? await readExported("bundled", kind, domain)
    : await exists(`repositories/bundled/${kind}/${domain}`) ? await exportService("bundled", kind, domain) : null;
  const row = await classify(kind, domain, local, builtIn, loaded, device.serviceErrors);
  rows.push(row);
  console.log(`${row.verdict.padEnd(9)} ${kind}/${domain}  ${row.notes.join("; ")}`);
}

const report = rows.map((row) => `| ${row.kind}/${row.domain} | ${row.verdict} | ${row.notes.join("; ").replaceAll("|", "\\|")} |`);
await writeFile(join(out, "report.md"), ["| Service | Verdict | Notes |", "|---|---|---|", ...report, ""].join("\n"));
console.log(`\nExport and report: ${out}`);

if (values.apply) {
  const applied = rows.filter((row) => row.verdict === "replace" || row.verdict === "merge");
  for (const row of applied) {
    for (const [path, text] of Object.entries(row.merged)) {
      const target = join(ROOT, BUNDLE, row.kind, row.domain, path);
      const previous = existsSync(target) ? await readFile(target, "utf8") : text;
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, previous.endsWith("\n") && !text.endsWith("\n") ? `${text}\n` : text);
    }
  }
  console.log(`Applied ${applied.length} services; conflicts and Local-only services were not written.`);
  await run(["bun", "run", "build:services"]);
  await run(["bun", "run", "lint"]);
}

if (values.delete) {
  const candidates = rows.filter((row) => row.verdict === "redundant" || row.verdict === "stale");
  for (const row of candidates) {
    const unchanged = await Promise.all(Object.entries(row.files).map(async ([path, bytes]) => {
      const { size } = await vm("ox.fs.stat", { purpose: "Recheck before delete", path: `repositories/local/${row.kind}/${row.domain}/${path}` }) as { size: number };
      return size === bytes.length;
    }));
    if (unchanged.includes(false)) { console.log(`skip ${row.domain}: changed since export`); continue; }
    try {
      await vm("ox.service.delete", { purpose: `Delete Local ${row.domain}`, domain: row.domain });
      console.log(`deleted ${row.domain}`);
    } catch (error) {
      console.log(`failed ${row.domain}: ${(error as VmError).message ?? error}`);
    }
  }
}
