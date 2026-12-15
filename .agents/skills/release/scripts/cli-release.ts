import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, run } from "../../../lib.ts";

type Bump = "patch" | "minor" | "major";
type Plan =
  | { action: "skip"; latest: string; reason: string }
  | { action: "publish"; latest: string; version: string; sha: string; source: "tag" | "pending" | "bump" };

const TAG_PREFIX = "ox-cli-v";
const PACKAGE = "apps/cli/package.json";
const LOCKFILE = "bun.lock";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    event: { type: "string" },
    tag: { type: "string" },
    bump: { type: "string", default: "patch" },
    mode: { type: "string", default: "dry-run" },
    notes: { type: "string" },
    to: { type: "string" },
  },
  strict: true,
});

const git = async (...args: string[]) => (await run(["git", ...args], { capture: true })).stdout.trim();

function parse(version: string): [number, number, number] {
  const match = SEMVER.exec(version);
  if (!match) throw new Error(`Invalid version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: string, b: string): number {
  const [x, y] = [parse(a), parse(b)];
  for (let index = 0; index < 3; index++) if (x[index] !== y[index]) return x[index] - y[index];
  return 0;
}

function bumped(version: string, bump: Bump): string {
  const [major, minor, patch] = parse(version);
  switch (bump) {
    case "major": return `${major + 1}.0.0`;
    case "minor": return `${major}.${minor + 1}.0`;
    case "patch": return `${major}.${minor}.${patch + 1}`;
  }
}

async function latestTag(below?: string): Promise<string> {
  const versions = (await git("tag", "--list", `${TAG_PREFIX}*`)).split("\n")
    .map(tag => tag.slice(TAG_PREFIX.length)).filter(version => SEMVER.test(version))
    .filter(version => !below || compare(version, below) < 0).sort(compare);
  const latest = versions.at(-1);
  if (!latest) throw new Error(`No ${TAG_PREFIX}* tags found; fetch tags with fetch-depth: 0`);
  return latest;
}

async function packageVersion(): Promise<string> {
  return (JSON.parse(await readFile(join(ROOT, PACKAGE), "utf8")) as { version: string }).version;
}

async function releaseInputs(): Promise<string[]> {
  const workflow = Bun.YAML.parse(await readFile(join(ROOT, ".github/workflows/cli.yml"), "utf8")) as { on: { push: { paths: string[] } } };
  return workflow.on.push.paths.filter(path => !path.startsWith(".github/") && !path.startsWith(".agents/"));
}

async function changesSince(latest: string, to = "HEAD"): Promise<string[]> {
  const log = await git("log", "--no-merges", "--format=%h %s", `${TAG_PREFIX}${latest}..${to}`, "--", ...await releaseInputs());
  return log ? log.split("\n") : [];
}

async function requireOnMain(sha: string): Promise<void> {
  await git("fetch", "--quiet", "origin", "main:refs/remotes/origin/main");
  const { code } = await run(["git", "merge-base", "--is-ancestor", sha, "origin/main"], { allowFailure: true, capture: true });
  if (code !== 0) throw new Error(`${sha} is not on main`);
}

async function writeVersion(version: string): Promise<void> {
  const packagePath = join(ROOT, PACKAGE);
  const metadata = await readFile(packagePath, "utf8");
  const current = await packageVersion();
  await writeFile(packagePath, metadata.replace(`"version": "${current}"`, `"version": "${version}"`));
  const lockPath = join(ROOT, LOCKFILE);
  const lock = await readFile(lockPath, "utf8");
  const anchor = `"name": "@openox/cli",\n      "version": "${current}"`;
  if (!lock.includes(anchor)) throw new Error(`${LOCKFILE} has no @openox/cli ${current} workspace entry`);
  await writeFile(lockPath, lock.replace(anchor, `"name": "@openox/cli",\n      "version": "${version}"`));
}

async function commitVersion(version: string, latest: string, changes: string[]): Promise<string> {
  await writeVersion(version);
  await git("config", "user.name", "github-actions[bot]");
  await git("config", "user.email", "41898583+github-actions[bot]@users.noreply.github.com");
  await git("add", PACKAGE, LOCKFILE);
  const message = [
    `Release Ox CLI ${version}`,
    "",
    "Changes:",
    `- Bump the Ox CLI from ${latest} to ${version} for ${changes.length} CLI commits since ${TAG_PREFIX}${latest}`,
    "",
    "Testing:",
    "- cli-release.yml runs bun run ci and the four-platform standalone checks before publishing",
    "",
    "Related:",
    "- None",
  ].join("\n");
  await git("commit", "--quiet", "-m", message);
  await git("push", "--quiet", "origin", "HEAD:main");
  return git("rev-parse", "HEAD");
}

async function plan(): Promise<Plan> {
  const current = await packageVersion();
  const head = await git("rev-parse", "HEAD");
  if (values.event === "push") {
    const tag = values.tag ?? "";
    if (tag !== `${TAG_PREFIX}${current}`) throw new Error(`Tag ${tag} does not match ${PACKAGE} version ${current}`);
    await requireOnMain(head);
    return { action: "publish", latest: await latestTag(current), version: current, sha: head, source: "tag" };
  }
  const latest = await latestTag();
  await requireOnMain(head);
  if (compare(current, latest) > 0) return { action: "publish", latest, version: current, sha: head, source: "pending" };
  if (compare(current, latest) < 0) throw new Error(`${PACKAGE} version ${current} is behind ${TAG_PREFIX}${latest}`);
  const changes = await changesSince(latest);
  if (!changes.length) return { action: "skip", latest, reason: "no CLI changes since latest release" };
  const bump = values.bump as Bump;
  if (!["patch", "minor", "major"].includes(bump)) throw new Error(`Invalid bump: ${bump}`);
  const version = bumped(latest, bump);
  if (values.mode !== "release") return { action: "publish", latest, version, sha: head, source: "bump" };
  return { action: "publish", latest, version, sha: await commitVersion(version, latest, changes), source: "bump" };
}

async function output(entries: Record<string, string>): Promise<void> {
  const file = Bun.env.GITHUB_OUTPUT;
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${value}`).join("\n");
  if (file) await appendFile(file, `${lines}\n`);
}

async function notes(previous: string, to: string): Promise<string> {
  const changes = await changesSince(previous, to);
  return [
    "Standalone Ox CLI for macOS and Linux.",
    "",
    "Install: `curl -fsSL https://raw.githubusercontent.com/ziyzhu/openox/main/apps/cli/install.sh | sh`",
    "Update an installed CLI: `ox update`",
    "",
    `Changes since ${TAG_PREFIX}${previous}:`,
    ...(changes.length ? changes.map(change => `- ${change}`) : ["- Release metadata only"]),
  ].join("\n");
}

if (values.notes) {
  console.log(await notes(values.notes, values.to ?? "HEAD"));
} else {
  const result = await plan();
  const publish = result.action === "publish" && (result.source === "tag" || values.mode === "release");
  console.log(`cli-release ${Object.entries({ event: values.event, mode: values.mode, ...result, publish }).map(([key, value]) => `${key}=${value}`).join(" ")}`);
  await output(result.action === "publish"
    ? { publish: String(publish), version: result.version, sha: result.sha, previous: result.latest }
    : { publish: "false", previous: result.latest });
}
