import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";
import { expandHome } from "./agent-sessions.ts";

export type GitRepository = { root: string; name: string; remote?: string; summary?: GitSummary };
export type GitSummary = { branch: string | null; ahead: number; behind: number; changes: number; checkedAt: string };
export type GitChange = { path: string; status: string; added: number | null; deleted: number | null };
export type GitCommit = { sha: string; subject: string; date: string };
export type GitStatus = GitSummary & { upstream: string | null; commits: GitCommit[]; changes: number; files: GitChange[]; truncated: boolean; branches: string[] };
export type GitDiff = { diff: string; binary: boolean; truncated: boolean };
export type GitCommitFiles = { body: string; files: GitChange[]; truncated: boolean };

const execute = promisify(execFile);
const GIT_TIMEOUT_MS = 2000;
const GIT_BUFFER_BYTES = 4 * 1024 * 1024;
const COMMIT_LIMIT = 20;
const FILE_LIMIT = 200;
const BRANCH_LIMIT = 100;
const DIFF_BYTES = 64 * 1024;
const COMMIT_BODY_CHARACTERS = 8 * 1024;
const COUNTED_UNTRACKED = 50;

function git(directory: string, args: string[]): Promise<string | undefined> {
  return execute("git", ["--no-optional-locks", "-C", directory, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_BUFFER_BYTES })
    .then(({ stdout }) => stdout, (error: { code?: unknown; stdout?: unknown }) => error.code === 1 && typeof error.stdout === "string" ? error.stdout : undefined);
}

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

export async function repositoryRoot(directory: string) {
  const reported = (await git(directory, ["rev-parse", "--show-toplevel"]))?.trim();
  return reported ? resolve(reported) : undefined;
}

export async function describeRepository(directory: string): Promise<GitRepository | undefined> {
  const root = await repositoryRoot(directory);
  if (!root) return undefined;
  const remote = remoteWebURL((await git(root, ["remote", "get-url", "origin"]))?.trim() ?? "");
  return { root, name: basename(root), ...(remote ? { remote } : {}) };
}

function parseStatus(output: string) {
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const entries: { path: string; status: string }[] = [];
  const records = output.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.startsWith("# branch.head ")) branch = record.slice(14) === "(detached)" ? null : record.slice(14);
    else if (record.startsWith("# branch.upstream ")) upstream = record.slice(18);
    else if (record.startsWith("# branch.ab ")) [ahead, behind] = record.slice(12).split(" ").map((value) => Math.abs(Number(value)) || 0) as [number, number];
    else if (record.startsWith("1 ")) entries.push({ status: changeLetter(record.slice(2, 4)), path: record.split(" ").slice(8).join(" ") });
    else if (record.startsWith("2 ")) { entries.push({ status: "R", path: record.split(" ").slice(9).join(" ") }); index += 1; }
    else if (record.startsWith("u ")) entries.push({ status: "U", path: record.split(" ").slice(10).join(" ") });
    else if (record.startsWith("? ")) entries.push({ status: "?", path: record.slice(2) });
  }
  return { branch, upstream, ahead, behind, entries };
}

function changeLetter(xy: string): string {
  if (xy.includes("D")) return "D";
  if (xy.includes("A")) return "A";
  if (xy.includes("R")) return "R";
  return "M";
}

function parseNumstat(output: string | undefined): Map<string, { added: number | null; deleted: number | null }> {
  const counts = new Map<string, { added: number | null; deleted: number | null }>();
  for (const line of output?.split("\0") ?? []) {
    const [added, deleted, ...path] = line.split("\t");
    if (!path.length) continue;
    const name = path.join("\t");
    counts.set(name, { added: added === "-" ? null : Number(added), deleted: deleted === "-" ? null : Number(deleted) });
  }
  return counts;
}

async function diffFromHead(root: string, args: string[]) {
  const current = await git(root, ["--literal-pathspecs", "diff", "HEAD", ...args]);
  if (current !== undefined) return current;
  if ((await git(root, ["rev-parse", "--verify", "-q", "HEAD"]))?.trim()) return undefined;
  const objectFormat = (await git(root, ["rev-parse", "--show-object-format"]))?.trim();
  if (objectFormat !== "sha1" && objectFormat !== "sha256") return undefined;
  const emptyTree = createHash(objectFormat).update("tree 0\0").digest("hex");
  return git(root, ["--literal-pathspecs", "diff", emptyTree, ...args]);
}

export async function repositoryStatus(root: string): Promise<GitStatus | undefined> {
  const status = await git(root, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
  if (status === undefined) return undefined;
  const parsed = parseStatus(status);
  const [log, numstat, branchList] = await Promise.all([
    parsed.upstream ? git(root, ["log", `--max-count=${COMMIT_LIMIT}`, "--format=%h%x09%aI%x09%s", "@{upstream}..HEAD"]) : Promise.resolve(""),
    parsed.entries.length ? diffFromHead(root, ["--numstat", "--no-renames", "-z"]) : Promise.resolve(""),
    git(root, ["for-each-ref", `--count=${BRANCH_LIMIT}`, "--sort=-committerdate", "--format=%(refname:lstrip=2)", "refs/heads"]),
  ]);
  const counts = parseNumstat(numstat);
  const commits = (log ?? "").split("\n").filter(Boolean).map((line) => {
    const [sha, date, ...subject] = line.split("\t");
    return { sha: sha!, date: new Date(date!).toISOString(), subject: subject.join("\t") };
  });
  const listed = parsed.entries.slice(0, FILE_LIMIT);
  const counted = new Set(listed.filter((entry) => entry.status === "?").slice(0, COUNTED_UNTRACKED).map((entry) => entry.path));
  const files = await Promise.all(listed.map(async (entry) => ({
    ...entry, ...(counts.get(entry.path) ?? (counted.has(entry.path) ? await untrackedCounts(root, entry.path) : { added: null, deleted: null })),
  })));
  return {
    branch: parsed.branch, upstream: parsed.upstream, ahead: parsed.ahead, behind: parsed.behind,
    changes: parsed.entries.length, commits, files, truncated: parsed.entries.length > FILE_LIMIT, checkedAt: new Date().toISOString(),
    branches: (branchList ?? "").split("\n").filter(Boolean),
  };
}

export async function repositoryChange(root: string, path: string) {
  const status = await git(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
  return status === undefined ? undefined : parseStatus(status).entries.slice(0, FILE_LIMIT).find(entry => entry.path === path);
}

async function untrackedCounts(root: string, path: string): Promise<{ added: number | null; deleted: number | null }> {
  const [line] = ((await git(root, ["diff", "--no-index", "--numstat", "--", "/dev/null", path])) ?? "").split("\n");
  const added = line?.split("\t")[0];
  return { added: added && added !== "-" ? Number(added) : null, deleted: 0 };
}

export async function commitFiles(root: string, sha: string): Promise<GitCommitFiles | undefined> {
  const tree = ["diff-tree", "-r", "-z", "--root", "--diff-merges=first-parent", "--no-commit-id", "--no-renames"];
  const [names, numstat, body] = await Promise.all([
    git(root, [...tree, "--name-status", sha]), git(root, [...tree, "--numstat", sha]), git(root, ["log", "-1", "--format=%b", sha]),
  ]);
  if (names === undefined) return undefined;
  const counts = new Map<string, { added: number | null; deleted: number | null }>();
  for (const record of (numstat ?? "").split("\0")) {
    const [added, deleted, ...path] = record.split("\t");
    if (path.length) counts.set(path.join("\t"), { added: added === "-" ? null : Number(added), deleted: deleted === "-" ? null : Number(deleted) });
  }
  const records = names.split("\0").filter(Boolean);
  const changes: GitChange[] = [];
  for (let index = 0; index + 1 < records.length; index += 2) {
    const path = records[index + 1]!;
    changes.push({ path, status: changeLetter(records[index]!), ...(counts.get(path) ?? { added: null, deleted: null }) });
  }
  return { body: (body ?? "").trim().slice(0, COMMIT_BODY_CHARACTERS), files: changes.slice(0, FILE_LIMIT), truncated: changes.length > FILE_LIMIT };
}

export async function repositoryDiff(root: string, path: string, untracked: boolean): Promise<GitDiff | undefined> {
  const output = untracked ? await git(root, ["diff", "--no-index", "--no-color", "--", "/dev/null", path]) :
    await diffFromHead(root, ["--no-color", "--no-renames", "--", path]);
  return limitDiff(output);
}

export async function commitDiff(root: string, sha: string, path: string): Promise<GitDiff | undefined> {
  return limitDiff(await git(root, ["show", "--format=", "--diff-merges=first-parent", "--no-color", "--no-renames", sha, "--", path]));
}

function limitDiff(output: string | undefined): GitDiff | undefined {
  if (output === undefined) return undefined;
  const binary = /^Binary files /m.test(output);
  const bytes = Buffer.from(output);
  const truncated = bytes.length > DIFF_BYTES;
  return { diff: truncated ? bytes.subarray(0, DIFF_BYTES).toString("utf8").replace(/\n[^\n]*$/, "\n") : output, binary, truncated };
}

export async function switchBranch(root: string, branch: string): Promise<string | undefined> {
  const location = await git(root, ["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  const [worktree, gitDirectory] = location?.trimEnd().split(/\r?\n/) ?? [];
  if (!worktree || resolve(worktree) !== root || !gitDirectory) return "The reported worktree is no longer a Git repository";
  return await execute("git", ["-C", root, "--git-dir", gitDirectory, "--work-tree", root, "switch", "--no-guess", "--", branch],
    { timeout: 10_000, maxBuffer: GIT_BUFFER_BYTES })
    .then(() => undefined, (error: { stderr?: unknown }) => String(error.stderr ?? "git switch failed").trim().split("\n").slice(0, 4).join("\n"));
}

export function summarize(status: GitStatus): GitSummary {
  return { branch: status.branch, ahead: status.ahead, behind: status.behind, changes: status.changes, checkedAt: status.checkedAt };
}
