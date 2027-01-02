import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, run, runCheck } from "../../../lib.ts";

type Port = { app: string; extensions: string[]; platformOnly: string; platformPrefix: string; retained?: string[] };

export const portedPath = (relative: string, port: Port) => relative.replace(/(^|\/)IOS(?=[A-Z])/g, `$1${port.platformPrefix}`);

const portsFile = ".agents/skills/rewrite/ports.json";
const mirroredRoots = ["Client/", "Runtime/", "Platform/", "Diagnostics/"];
const swiftRoots = ["apps/ios/", "apps/shared/"];

async function tracked(pattern: string): Promise<string[]> {
  const listed = await run(["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", pattern], { cwd: ROOT, capture: true });
  return listed.stdout.split("\n").filter(file => file && existsSync(join(ROOT, file)));
}

async function checkPort(name: string, port: Port, swift: Set<string>, failures: string[]): Promise<string> {
  const root = `apps/${port.app}/`;
  const sources = (await Promise.all(port.extensions.map(extension => tracked(`${root}*${extension}`)))).flat()
    .map(file => file.slice(root.length)).filter(file => !file.includes("/build/"));
  const ported = new Map<string, number>(mirroredRoots.map(prefix => [prefix, 0]));
  for (const file of sources) {
    if (file.startsWith(port.platformOnly) || port.retained?.some(prefix => file.startsWith(prefix))) continue;
    const prefix = mirroredRoots.find(candidate => file.startsWith(candidate));
    if (!prefix) {
      failures.push(`${root}${file}: place it under ${[...mirroredRoots, port.platformOnly].join(", ")}`);
      continue;
    }
    const stem = file.slice(0, file.lastIndexOf("."));
    const counterparts = swiftRoots.flatMap(base => [base + stem + ".swift", base + stem.replace(new RegExp(`(^|/)${port.platformPrefix}(?=[A-Z])`, "g"), "$1IOS") + ".swift"]);
    if (!counterparts.some(path => swift.has(path))) {
      failures.push(`${root}${file}: no Swift counterpart at ${[...new Set(counterparts)].join(" or ")}`);
      continue;
    }
    ported.set(prefix, ported.get(prefix)! + 1);
  }
  const skipped = new Set(Object.keys((JSON.parse(readFileSync(join(ROOT, ".agents/skills/rewrite/not-applicable.json"), "utf8")) as Record<string, Record<string, string>>)[name] ?? {}));
  const totals = mirroredRoots.map(prefix => {
    const total = [...swift].filter(path => !skipped.has(path) && swiftRoots.some(base => path.startsWith(base + prefix))).length;
    return `${prefix.slice(0, -1)} ${ported.get(prefix)}/${total}`;
  });
  return `${name} ${totals.join(", ")}`;
}

export async function check(): Promise<string> {
  const ports = JSON.parse(readFileSync(join(ROOT, portsFile), "utf8")) as Record<string, Port>;
  const swift = new Set(await tracked("*.swift"));
  const failures: string[] = [];
  const summaries: string[] = [];
  for (const [name, port] of Object.entries(ports)) summaries.push(await checkPort(name, port, swift, failures));
  if (failures.length) throw new Error(`port parity checks failed:\n${failures.join("\n")}`);
  return `port parity ${summaries.join("; ") || "no ports registered"}`;
}

if (import.meta.main) await runCheck(check);
