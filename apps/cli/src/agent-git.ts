import { execFile } from "node:child_process";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";
import { expandHome } from "./agent-sessions.ts";

export type GitRepository = { root: string; name: string; remote?: string };

const execute = promisify(execFile);
const GIT_TIMEOUT_MS = 2000;

function words(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
}

export function gitDirectories(command: string, cwd: string): string[] {
  const directories = new Set<string>();
  let current = cwd;
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const parts = words(segment.trim());
    while (parts[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[0])) parts.shift();
    if (parts[0] === "cd" && parts[1]) current = resolve(current, expandHome(parts[1]));
    if (parts[0] !== "git") continue;
    let directory = current;
    for (let index = 1; index < parts.length - 1 && parts[index]!.startsWith("-"); index += 1) {
      if (parts[index] === "-C") directory = resolve(directory, expandHome(parts[++index]!));
    }
    directories.add(directory);
  }
  return [...directories];
}

export function remoteWebURL(remote: string): string | undefined {
  const scp = remote.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/);
  const candidate = scp ? `https://${scp[1]}/${scp[2]}` : remote.replace(/^(ssh|git):\/\//, "https://");
  let url: URL;
  try { url = new URL(candidate); } catch { return undefined; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const path = url.pathname.replace(/\.git$/, "").replace(/\/+$/, "");
  return path ? `https://${url.hostname}${path}` : undefined;
}

export async function describeRepository(directory: string): Promise<GitRepository | undefined> {
  const git = (args: string[]) => execute("git", ["-C", directory, ...args], { timeout: GIT_TIMEOUT_MS }).then(({ stdout }) => stdout.trim(), () => "");
  const root = await git(["rev-parse", "--show-toplevel"]);
  if (!root) return undefined;
  const remote = remoteWebURL(await git(["remote", "get-url", "origin"]));
  return { root, name: basename(root), ...(remote ? { remote } : {}) };
}
