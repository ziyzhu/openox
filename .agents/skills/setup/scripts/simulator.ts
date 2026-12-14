import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { run } from "../../../lib.ts";

// Shared pool leases: ~/.cache/sim-leases/<UDID>/ (see the global ios-simulator skill, scripts/lease.sh).
// A runner holding the caller's lease reuses it; otherwise it takes and releases its own.
const LEASES = Bun.env.SIM_LEASE_DIR ?? join(homedir(), ".cache", "sim-leases");
const STALE_MS = 120 * 60_000;

export async function claimSimulator(device: string, task = "openox-qa"): Promise<() => void> {
  const { udid } = await resolveSimulator(device);
  const path = join(LEASES, udid);
  const owner = join(path, "owner");
  if (Bun.env.SIM_LEASE_UDID === udid && existsSync(owner)) {
    const timer = setInterval(() => { try { utimesSync(path, new Date(), new Date()); } catch {} }, 60_000).unref();
    return () => clearInterval(timer);
  }
  mkdirSync(join(LEASES, "last"), { recursive: true });
  try { mkdirSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (Date.now() - statSync(path).mtimeMs < STALE_MS) {
      const holder = (() => { try { return readFileSync(owner, "utf8").trim(); } catch { return "unknown"; } })();
      throw new Error(`${device} is leased (${holder}); lease another pool simulator, or set SIM_LEASE_UDID to reuse your own lease`);
    }
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path);
  }
  writeFileSync(owner, `project=openox task=${task} host=${hostname().split(".")[0]} since=${new Date().toISOString()}\n`);
  const timer = setInterval(() => { try { utimesSync(path, new Date(), new Date()); } catch {} }, 60_000).unref();
  return () => {
    clearInterval(timer);
    try { writeFileSync(join(LEASES, "last", udid), "openox\n"); rmSync(path, { recursive: true, force: true }); } catch {}
  };
}

export async function resolveSimulator(device: string) {
  const { stdout } = await run(["xcrun", "simctl", "list", "devices", "available", "--json"], { capture: true });
  const inventory = JSON.parse(stdout) as {
    devices?: Record<string, Array<{ name: string; udid: string; state: string; isAvailable?: boolean }>>;
  };
  const targets = Object.entries(inventory.devices ?? {}).flatMap(([runtime, devices]) =>
    devices.map(candidate => ({ ...candidate, runtime })))
    .filter(candidate => (candidate.name === device || candidate.udid === device) && candidate.isAvailable !== false);
  if (targets.length !== 1) throw new Error(`Simulator ${device} is unavailable or ambiguous; provision the QA pool first`);
  return targets[0]!;
}

export async function requireSimulator(device: string): Promise<boolean> {
  const target = await resolveSimulator(device);
  if (target.state !== "Booted" && target.state !== "Shutdown") throw new Error(`${device} is ${target.state}; wait before running QA`);
  return target.state === "Booted";
}
