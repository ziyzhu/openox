import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(__dirname, "browser-page-state.js"), "utf8");

export function browserPageState(selector: string | null = null) {
  return `${source}(${JSON.stringify(selector)})`;
}
