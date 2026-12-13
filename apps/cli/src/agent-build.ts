import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { C, terminalText } from "./lib.ts";

type ServeBuild = { pid: number; executable: string; builtAt: number; launchdLabel: string | null };

const recordPath = () => join(process.env.OX_AGENT_STATE_DIR ?? join(homedir(), ".ox", "agent-serve"), "serve.json");
const executable = () => import.meta.path.startsWith("/$bunfs/") ? process.execPath : Bun.main;

async function builtAt(path: string): Promise<number | null> {
  try { return (await stat(path)).mtimeMs; }
  catch { return null; }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export async function recordServeBuild(): Promise<() => Promise<void>> {
  const path = executable();
  const record: ServeBuild = {
    pid: process.pid,
    executable: path,
    builtAt: await builtAt(path) ?? 0,
    launchdLabel: process.env.XPC_SERVICE_NAME && process.env.XPC_SERVICE_NAME !== "0" ? process.env.XPC_SERVICE_NAME : null,
  };
  await mkdir(dirname(recordPath()), { recursive: true });
  await writeFile(recordPath(), JSON.stringify(record));
  return async () => {
    const current = await readRecord();
    if (current?.pid === process.pid) await rm(recordPath(), { force: true });
  };
}

async function readRecord(): Promise<ServeBuild | null> {
  try { return JSON.parse(await readFile(recordPath(), "utf8")) as ServeBuild; }
  catch { return null; }
}

function restartCommand(record: ServeBuild): string {
  if (record.launchdLabel) return `launchctl kickstart -k gui/${process.getuid?.() ?? "$(id -u)"}/${record.launchdLabel}`;
  return `kill ${record.pid} and start \`ox agent serve\` again`;
}

export async function staleServeNotice(args: string[]): Promise<void> {
  if (process.env.OX_NO_STALE_CHECK) return;
  const [command, subcommand] = args.filter(argument => !argument.startsWith("-"));
  if (command === "agent" && subcommand === "serve") return;
  const record = await readRecord();
  if (!record || record.pid === process.pid || !alive(record.pid)) return;
  const current = await builtAt(record.executable);
  if (current === null || current === record.builtAt) return;
  const message = `ox agent serve (pid ${record.pid}) is running a stale build of ${record.executable}; restart it: ${restartCommand(record)}`;
  process.stderr.write(`${terminalText(`warning: ${message}`, [C.harvest], process.stderr)}\n`);
}
