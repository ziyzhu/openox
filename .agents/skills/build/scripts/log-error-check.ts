import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT, runCheck } from "../../../lib.ts";

const call = /\bLog\.\w+\.(?:debug|info|warning|error)\([^\n]*localizedDescription/g;
const rule = "pass the error as `Log.<category>.<level>(\"Event.name …\", error: error)` so logs keep its type, domain, code and underlying chain";

export async function check(): Promise<string> {
  const failures: string[] = [];
  for await (const file of new Bun.Glob("apps/**/*.swift").scan(ROOT)) {
    const text = await readFile(join(ROOT, file), "utf8");
    for (const match of text.matchAll(call)) {
      const line = text.slice(0, match.index).split("\n").length;
      failures.push(`${file}:${line}: logs error.localizedDescription; ${rule}`);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
  return "Log calls pass errors structurally";
}

if (import.meta.main) await runCheck(check);
