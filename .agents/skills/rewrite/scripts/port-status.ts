import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, run } from "../../../lib.ts";
import { portedPath } from "../../build/scripts/port-parity-check.ts";

type Port = { app: string; extension: string; platformOnly: string; platformPrefix: string };

const usage = "Usage: bun .agents/skills/rewrite/scripts/port-status.ts <target> [--root Client|Runtime|Platform|Diagnostics] [--missing] [--json]";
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

const listed = await run(["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", "apps/ios/*.swift", "apps/shared/*.swift"], { cwd: ROOT, capture: true });
const swift = listed.stdout.split("\n").filter(file => file && existsSync(join(ROOT, file)));
const order = ["Diagnostics/", "Platform/", "Runtime/", "Client/"];
const rows = swift.flatMap(path => {
  const relative = path.replace(/^apps\/(ios|shared)\//, "");
  const root = order.find(prefix => relative.startsWith(prefix));
  if (!root || (rootFilter && root !== rootFilter)) return [];
  const destination = `apps/${port.app}/${portedPath(relative.slice(0, -".swift".length), port)}${port.extension}`;
  const lines = readFileSync(join(ROOT, path), "utf8").split("\n").length;
  return [{ root, source: path, destination, lines, ported: existsSync(join(ROOT, destination)) }];
}).sort((left, right) => order.indexOf(left.root) - order.indexOf(right.root) || left.source.localeCompare(right.source));

const shown = args.includes("--missing") ? rows.filter(row => !row.ported) : rows;
if (args.includes("--json")) {
  console.log(JSON.stringify(shown, null, 2));
} else {
  for (const prefix of order) {
    const group = rows.filter(row => row.root === prefix);
    if (!group.length) continue;
    const done = group.filter(row => row.ported);
    const lines = (items: typeof group) => items.reduce((sum, row) => sum + row.lines, 0);
    console.log(`${prefix.slice(0, -1)}: ${done.length}/${group.length} files, ${lines(done)}/${lines(group)} Swift lines`);
    for (const row of shown.filter(item => item.root === prefix)) console.log(`  ${row.ported ? "✓" : "·"} ${row.source} → ${row.destination} (${row.lines})`);
  }
}
