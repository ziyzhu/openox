import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import config from "../../../../.github/ci.json";
import { run } from "../../../lib.ts";

type Target = "ios" | "macos" | "android" | "storage" | "cli";
const TARGETS: Target[] = ["ios", "macos", "android", "storage", "cli"];
const inputs: Record<string, string[]> = config.inputs;

function patterns(name: string): string[] {
  return inputs[name]!.flatMap(entry => entry.startsWith("@") ? patterns(entry.slice(1)) : [entry]);
}

export function changedTargets(paths: string[] | null): Record<Target, boolean> {
  return Object.fromEntries(TARGETS.map(target => {
    const globs = patterns(target).map(pattern => new Bun.Glob(pattern));
    return [target, paths === null || paths.some(path => globs.some(glob => glob.match(path)))];
  })) as Record<Target, boolean>;
}

export async function changedPaths(base: string | undefined, head: string): Promise<string[] | null> {
  if (!base || /^0+$/.test(base)) return null;
  const known = async () => (await run(["git", "cat-file", "-e", `${base}^{commit}`], { capture: true, allowFailure: true })).code === 0;
  if (!await known()) await run(["git", "fetch", "--no-tags", "--quiet", "origin", base], { capture: true, allowFailure: true });
  if (!await known()) return null;
  return (await run(["git", "diff", "--no-renames", "--name-only", base, head], { capture: true })).stdout.split("\n").filter(Boolean);
}

if (import.meta.main) {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: { base: { type: "string" }, head: { type: "string", default: "HEAD" } }, strict: true });
  const paths = await changedPaths(values.base, values.head!);
  const targets = changedTargets(paths);
  const native = [targets.ios && "ios", (targets.macos || targets.storage) && "macos"].filter(Boolean);
  const lines = [...TARGETS.map(target => `${target}=${targets[target]}`), `native=${JSON.stringify(native)}`];
  console.log(lines.join("\n"));
  if (Bun.env.GITHUB_OUTPUT) appendFileSync(Bun.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  if (Bun.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(Bun.env.GITHUB_STEP_SUMMARY, `Changed paths: ${paths === null ? "unknown, running everything" : paths.length}\n\n${lines.map(line => `- \`${line}\``).join("\n")}\n`);
  }
}
