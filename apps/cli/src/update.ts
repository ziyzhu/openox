import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { C, terminalText } from "./lib.ts";

const REPOSITORY = "ziyzhu/openox";
const INSTALL_URL = `https://raw.githubusercontent.com/${REPOSITORY}/main/apps/cli/install.sh`;
const releasesUrl = () => process.env.OX_CLI_RELEASES_URL ?? `https://api.github.com/repos/${REPOSITORY}/releases`;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 1500;

type UpdateState = { checkedAt: number; latest: string | null };

export const isStandalone = () => import.meta.path.startsWith("/$bunfs/");
const statePath = () => process.env.OX_UPDATE_STATE ?? join(homedir(), ".ox", "update-check.json");

export function newerVersion(latest: string, current: string): boolean {
  const parse = (version: string) => version.split(".").map(Number);
  const [a, b] = [parse(latest), parse(current)];
  for (let index = 0; index < 3; index++) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return false;
}

export async function latestRelease(signal?: AbortSignal): Promise<string | null> {
  const response = await fetch(`${releasesUrl()}?per_page=100`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "ox-cli" },
    signal,
  });
  if (!response.ok) throw new Error(`GitHub releases returned ${response.status}`);
  const releases = await response.json() as Array<{ tag_name: string; draft: boolean; prerelease: boolean }>;
  const versions = releases
    .filter(release => !release.draft && !release.prerelease)
    .map(release => /^ox-cli-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1])
    .filter((version): version is string => version !== undefined);
  return versions.reduce<string | null>((best, version) => (!best || newerVersion(version, best) ? version : best), null);
}

async function readState(): Promise<UpdateState | null> {
  try { return JSON.parse(await readFile(statePath(), "utf8")) as UpdateState; }
  catch { return null; }
}

async function refreshState(): Promise<void> {
  const latest = await latestRelease(AbortSignal.timeout(CHECK_TIMEOUT_MS));
  await mkdir(dirname(statePath()), { recursive: true });
  await writeFile(statePath(), JSON.stringify({ checkedAt: Date.now(), latest } satisfies UpdateState));
}

function notifies(args: string[]): boolean {
  if (!process.stderr.isTTY || process.env.OX_NO_UPDATE_CHECK || process.env.CI) return false;
  const [command, subcommand] = args.filter(argument => !argument.startsWith("-"));
  if (command === "update" || (command === "agent" && subcommand === "serve")) return false;
  return !args.includes("--json") && !args.includes("--version") && !args.includes("-v");
}

export async function updateNotice(current: string, args: string[]): Promise<() => Promise<void>> {
  if (!isStandalone() || !notifies(args)) return async () => {};
  const state = await readState();
  const refresh = !state || Date.now() - state.checkedAt > CHECK_INTERVAL_MS ? refreshState().catch(() => {}) : Promise.resolve();
  return async () => {
    await refresh;
    const latest = (await readState())?.latest;
    if (!latest || !newerVersion(latest, current)) return;
    process.stderr.write(`\n${terminalText(`A new Ox CLI is available: ${current} → ${latest}. Run \`ox update\`.`, [C.harvest], process.stderr)}\n`);
  };
}

export async function update(args: string[], current: string): Promise<void> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log("Usage: ox update\n\nInstalls the latest Ox CLI release over this executable.");
    return;
  }
  if (!isStandalone()) {
    throw new Error(`ox update replaces the standalone executable; this ox runs from source or npm. Install the standalone CLI with: curl -fsSL ${INSTALL_URL} | sh`);
  }
  const latest = await latestRelease(AbortSignal.timeout(15_000));
  if (!latest) throw new Error("No Ox CLI release is available");
  if (!newerVersion(latest, current)) {
    console.log(`Ox CLI ${current} is up to date.`);
    return;
  }
  const script = await fetch(INSTALL_URL, { signal: AbortSignal.timeout(15_000) });
  if (!script.ok) throw new Error(`Downloading the installer returned ${script.status}`);
  const installer = Bun.spawn({
    cmd: ["/bin/sh", "-s"],
    stdin: new TextEncoder().encode(await script.text()),
    env: { ...process.env, OX_INSTALL_DIR: dirname(process.execPath), OX_CLI_VERSION: latest },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await installer.exited !== 0) throw new Error("The update did not install");
  await mkdir(dirname(statePath()), { recursive: true });
  await writeFile(statePath(), JSON.stringify({ checkedAt: Date.now(), latest } satisfies UpdateState));
}
