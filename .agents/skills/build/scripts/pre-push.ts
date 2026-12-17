import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, run } from "../../../lib.ts";
import { changedPaths, changedTargets } from "./changed-targets.ts";

const MAIN = "refs/heads/main";
const HOMEBREW_JDK = "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home";
const detached = { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
const say = (message: string) => console.error(`pre-push: ${message}`);

function gh<T>(args: string[]): T | null {
  if (!Bun.which("gh")) return null;
  const result = Bun.spawnSync(["gh", ...args], { cwd: ROOT, stdout: "pipe", stderr: "ignore", timeout: 5000 });
  if (result.exitCode !== 0) return null;
  return JSON.parse(result.stdout.toString()) as T;
}

function warnIfMainIsRed(): void {
  type Run = { databaseId: number; conclusion: string; headSha: string; url: string };
  const runs = gh<Run[]>(["run", "list", "--branch", "main", "--workflow", "CI", "--status", "completed", "--limit", "5", "--json", "databaseId,conclusion,headSha,url"]);
  const latest = runs?.find(entry => entry.conclusion === "success" || entry.conclusion === "failure");
  if (!latest) return say("could not read main CI status; continuing");
  if (latest.conclusion === "success") return;
  const view = gh<{ jobs: { name: string; conclusion: string }[] }>(["run", "view", String(latest.databaseId), "--json", "jobs"]);
  const failed = view?.jobs.filter(job => job.conclusion === "failure").map(job => job.name).join(", ");
  say(`WARNING main CI is failing at ${latest.headSha.slice(0, 8)}${failed ? `: ${failed}` : ""}`);
  say(latest.url);
  say("pushing anyway; fix main first unless this push is the fix");
}

function javaHome(): string | null {
  if (Bun.env.JAVA_HOME) return Bun.env.JAVA_HOME;
  const system = Bun.spawnSync(["/usr/libexec/java_home", "-v", "21"], { stdout: "pipe", stderr: "ignore" });
  if (system.exitCode === 0) return system.stdout.toString().trim();
  return existsSync(HOMEBREW_JDK) ? HOMEBREW_JDK : null;
}

function acquire(lock: string): void {
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      return;
    } catch {
      const owner = Number(readFileSync(join(lock, "pid"), "utf8"));
      try {
        process.kill(owner, 0);
      } catch {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      throw new Error(`another pre-push build is running (pid ${owner}, lock ${lock})`);
    }
  }
}

async function verifyPushed(sha: string, remote: string): Promise<void> {
  const targets = changedTargets(await changedPaths(remote, sha) ?? await changedPaths("origin/main", sha));
  const home = join(tmpdir(), `openox-pre-push-${createHash("sha1").update(ROOT).digest("hex").slice(0, 12)}`);
  const tree = join(home, "source");
  const lock = join(home, "lock");
  const inTree = { cwd: tree, env: detached };
  mkdirSync(home, { recursive: true });
  acquire(lock);
  try {
    await run(["git", "worktree", "prune"]);
    if (existsSync(join(tree, ".git"))) await run(["git", "checkout", "--detach", "--force", sha], { ...inTree, capture: true });
    else await run(["git", "worktree", "add", "--detach", "--force", tree, sha], { capture: true });
    const native = targets.ios ? "ios" : targets.macos ? "macos" : null;
    say(`verifying ${sha.slice(0, 8)} in ${tree} targets=${["portable", native, targets.android && "android"].filter(Boolean).join(",")}`);
    await run(["bun", "--no-env-file", "install", "--frozen-lockfile"], { ...inTree, capture: true });
    await run(["bun", "--no-env-file", "run", "lint"], inTree);
    await run(["bun", "--no-env-file", "run", "build"], inTree);
    const drift = (await run(["git", "status", "--porcelain"], { ...inTree, capture: true })).stdout.trim();
    if (drift) throw new Error(`generated files are stale; run bun run build and commit: ${drift.split("\n").map(line => line.slice(3)).join(", ")}`);
    if (native) await run(["bun", "--no-env-file", "run", "ci", `--${native}-only`], inTree);
    if (targets.android) {
      const java = javaHome();
      if (!java) return say("WARNING no JDK 21 found; Android build skipped");
      await run(["./gradlew", "assembleDebug"], {
        cwd: join(tree, "apps/android"),
        env: { ...detached, JAVA_HOME: java, ANDROID_HOME: Bun.env.ANDROID_HOME ?? join(homedir(), "Library/Android/sdk") },
      });
    }
    say(`PASS ${sha.slice(0, 8)}`);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

const push = (await Bun.stdin.text()).split("\n").map(line => line.split(" ")).find(fields => fields[2] === MAIN && fields[1] && !/^0+$/.test(fields[1]));
if (!push) process.exit(0);
warnIfMainIsRed();
if (Bun.env.OX_SKIP_PREPUSH === "1") {
  say("verification skipped by OX_SKIP_PREPUSH=1");
  process.exit(0);
}
try {
  await verifyPushed(push[1]!, push[3]!);
} catch (error) {
  say(`BLOCKED ${(error as Error).message.split("\n")[0]}`);
  say("fix it, or set OX_SKIP_PREPUSH=1 to push anyway");
  process.exit(1);
}
