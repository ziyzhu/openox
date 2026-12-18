import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, run } from "../../../lib.ts";
import { portedPath } from "../../build/scripts/port-parity-check.ts";

type Port = { app: string; extensions: string[]; platformOnly: string; platformPrefix: string; retained?: string[]; syncedTo?: string };

const usage = "Usage: bun .agents/skills/rewrite/scripts/port-status.ts <target> [--root Client|Runtime|Platform|Diagnostics] [--missing] [--stale] [--json] [--tree [--write <path>]]";
const args = process.argv.slice(2);
const target = args.find(argument => !argument.startsWith("--") && args[args.indexOf(argument) - 1] !== "--root");
if (!target || args.includes("-h") || args.includes("--help")) {
  console.log(usage);
  process.exit(target ? 0 : 1);
}
const rootFilter = args.includes("--root") ? `${args[args.indexOf("--root") + 1]}/` : undefined;
const ports = JSON.parse(readFileSync(join(ROOT, ".agents/skills/rewrite/ports.json"), "utf8")) as Record<string, Port>;
const port = ports[target];
if (!port) {
  console.error(`Unknown target ${target}; add it to .agents/skills/rewrite/ports.json (${Object.keys(ports).join(", ")})`);
  process.exit(1);
}

const skipped = (JSON.parse(readFileSync(join(ROOT, ".agents/skills/rewrite/not-applicable.json"), "utf8")) as Record<string, Record<string, string>>)[target] ?? {};
const listed = await run(["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", "apps/ios/*.swift", "apps/shared/*.swift"], { cwd: ROOT, capture: true });
const swift = listed.stdout.split("\n").filter(file => file && existsSync(join(ROOT, file)));
const order = ["Diagnostics/", "Platform/", "Runtime/", "Client/"];
const rows = swift.flatMap(path => {
  const relative = path.replace(/^apps\/(ios|shared)\//, "");
  const root = order.find(prefix => relative.startsWith(prefix));
  if (!root || (rootFilter && root !== rootFilter)) return [];
  const stem = `apps/${port.app}/${portedPath(relative.slice(0, -".swift".length), port)}`;
  const existing = port.extensions.find(extension => existsSync(join(ROOT, stem + extension)));
  const lines = readFileSync(join(ROOT, path), "utf8").split("\n").length;
  const destination = stem + (existing ?? port.extensions[0]);
  const ported = existing !== undefined;
  if (skipped[path] && ported) throw new Error(`${path} is listed as not applicable but ${destination} exists; remove one`);
  return [{ root, source: path, destination, lines, ported, skipped: skipped[path] }];
}).sort((left, right) => order.indexOf(left.root) - order.indexOf(right.root) || left.source.localeCompare(right.source));

for (const path of Object.keys(skipped)) if (!rows.some(row => row.source === path) && !rootFilter) throw new Error(`not-applicable.json lists ${path}, which no longer exists`);
if (args.includes("--stale")) {
  await stale();
  process.exit(0);
}
const shown = args.includes("--missing") ? rows.filter(row => !row.ported && !row.skipped) : rows;
if (args.includes("--tree")) {
  const text = tree(rows);
  const destination = args.includes("--write") ? args[args.indexOf("--write") + 1] : undefined;
  if (destination) await Bun.write(join(ROOT, destination), text);
  else console.log(text);
} else if (args.includes("--json")) {
  console.log(JSON.stringify(shown, null, 2));
} else {
  for (const prefix of order) {
    const group = rows.filter(row => row.root === prefix);
    if (!group.length) continue;
    const done = group.filter(row => row.ported);
    const skippedCount = group.filter(row => row.skipped).length;
    const lines = (items: typeof group) => items.reduce((sum, row) => sum + row.lines, 0);
    const applicable = group.filter(row => !row.skipped);
    console.log(`${prefix.slice(0, -1)}: ${done.length}/${applicable.length} files, ${lines(done)}/${lines(applicable)} Swift lines${skippedCount ? `, ${skippedCount} not applicable` : ""}`);
    for (const row of shown.filter(item => item.root === prefix)) console.log(`  ${row.ported ? "✓" : row.skipped ? "–" : "·"} ${row.source} → ${row.destination} (${row.lines})`);
  }
}

async function stale() {
  if (!port.syncedTo) throw new Error(`ports.json has no syncedTo commit for ${target}; set it to the main commit the port last matched`);
  const base = (await run(["git", "merge-base", "HEAD", "main"], { cwd: ROOT, capture: true })).stdout.trim();
  const range = [port.syncedTo, base, "--", "apps/ios/*.swift", "apps/shared/*.swift"];
  const statuses = (await run(["git", "diff", "--name-status", "--no-renames", ...range], { cwd: ROOT, capture: true })).stdout;
  const counts = new Map((await run(["git", "diff", "--numstat", "--no-renames", ...range], { cwd: ROOT, capture: true })).stdout
    .split("\n").filter(Boolean).map(line => line.split("\t")).map(([added, removed, path]) => [path, `+${added} -${removed}`]));
  const changes = statuses.split("\n").filter(Boolean).map(line => line.split("\t")).flatMap(([status, path]) => {
    const relative = path.replace(/^apps\/(ios|shared)\//, "");
    if (!order.some(prefix => relative.startsWith(prefix))) return [];
    const stem = `apps/${port.app}/${portedPath(relative.slice(0, -".swift".length), port)}`;
    const destination = stem + (port.extensions.find(extension => existsSync(join(ROOT, stem + extension))) ?? port.extensions[0]);
    const ported = existsSync(join(ROOT, destination));
    const kind = status === "D" ? (ported ? "deleted" : undefined) : status === "A" ? (skipped[path] || ported ? undefined : "added") : ported ? "changed" : undefined;
    return kind ? [{ kind, path, destination, delta: counts.get(path) ?? "" }] : [];
  });
  console.log(`${target} synced to ${port.syncedTo}; Swift changes on main up to ${base.slice(0, 8)} that the port must follow:`);
  for (const kind of ["changed", "added", "deleted"]) {
    const group = changes.filter(change => change.kind === kind);
    if (!group.length) continue;
    console.log(`${kind} (${group.length}):`);
    for (const change of group) console.log(`  ${change.path} → ${change.destination} (${change.delta})`);
  }
  if (!changes.length) console.log("  none; advance syncedTo to the current main commit");
}

function tree(items: typeof rows): string {
  type Node = { children: Map<string, Node>; row?: (typeof rows)[number] };
  const rootNode: Node = { children: new Map() };
  for (const row of items) {
    let node = rootNode;
    const relative = row.destination.replace(`apps/${port.app}/`, "");
    for (const part of relative.split("/")) {
      if (!node.children.has(part)) node.children.set(part, { children: new Map() });
      node = node.children.get(part)!;
    }
    node.row = row;
  }
  const count = (node: Node): { done: number; missing: number; skipped: number } => {
    if (node.row) return { done: node.row.ported ? 1 : 0, missing: !node.row.ported && !node.row.skipped ? 1 : 0, skipped: node.row.skipped ? 1 : 0 };
    return [...node.children.values()].map(count).reduce((a, b) => ({ done: a.done + b.done, missing: a.missing + b.missing, skipped: a.skipped + b.skipped }), { done: 0, missing: 0, skipped: 0 });
  };
  const lines: string[] = [];
  const walk = (node: Node, indent: string) => {
    const entries = [...node.children.entries()].sort(([a, x], [b, y]) => Number(!!x.row) - Number(!!y.row) || a.localeCompare(b));
    entries.forEach(([name, child], index) => {
      const last = index === entries.length - 1;
      const branch = indent + (last ? "└── " : "├── ");
      if (child.row) {
        const mark = child.row.ported ? "✓" : child.row.skipped ? "–" : "·";
        const source = child.row.source.replace(/^apps\//, "");
        lines.push(child.row.skipped ? `${branch}– ${source.split("/").at(-1)}  (iOS only, see below)` : `${branch}${mark} ${name}${child.row.ported ? "" : `  ← ${source}`}`);
      } else {
        const c = count(child);
        lines.push(`${branch}${name}/  ${c.done}/${c.done + c.missing}${c.skipped ? ` (+${c.skipped} n/a)` : ""}`);
        walk(child, indent + (last ? "    " : "│   "));
      }
    });
  };
  const total = count(rootNode);
  walk(rootNode, "");
  const reasons = items.filter(row => row.skipped).map(row => `| \`${row.source.replace(/^apps\//, "")}\` | ${row.skipped} |`);
  return [
    `# ${port.app} port progress`,
    "",
    "Generated by `bun .agents/skills/rewrite/scripts/port-status.ts " + target + " --tree --write <path>`; do not edit by hand.",
    "",
    `**${total.done}/${total.done + total.missing}** Swift files ported; ${total.missing} remaining; ${total.skipped} not applicable on ${port.app}.`,
    "",
    "Legend: ✓ ported · missing (← its Swift source) – not applicable",
    "",
    "```text",
    `apps/${port.app}/  ${total.done}/${total.done + total.missing}${total.skipped ? ` (+${total.skipped} n/a)` : ""}`,
    ...lines,
    "```",
    "",
    "## Not applicable",
    "",
    "| Swift source | Why it has no port |",
    "| --- | --- |",
    ...reasons,
    "",
  ].join("\n");
}
