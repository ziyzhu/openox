import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT, run, runCheck } from "../../../lib.ts";

const exact = /^(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|workspace:\*)$/;
const fields = ["dependencies", "devDependencies", "optionalDependencies"] as const;

export async function check(): Promise<string> {
  const { stdout } = await run(["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", "package.json", "*/package.json"], { capture: true });
  const manifests = stdout.trim().split("\n").filter(manifest => manifest && !manifest.includes("node_modules/"));
  const failures: string[] = [];
  let count = 0;
  for (const manifest of manifests) {
    const pkg = JSON.parse(await readFile(join(ROOT, manifest), "utf8"));
    for (const field of fields) {
      for (const [name, spec] of Object.entries<string>(pkg[field] ?? {})) {
        count++;
        if (!exact.test(spec)) failures.push(`${manifest}: ${field}.${name} is "${spec}"; pin an exact version`);
      }
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
  return `pinned dependencies ${count} in ${manifests.length} manifests`;
}

if (import.meta.main) await runCheck(check);
