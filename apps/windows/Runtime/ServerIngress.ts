import { BlockList, isIP, type Socket } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const tailnet = new BlockList();
tailnet.addSubnet("100.64.0.0", 10, "ipv4");
tailnet.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

export type ServerIngress = { kind: "debug-loopback" | "tailscale"; interface: string; addresses: string[] };

function tailnetAddress(address: string) {
  const family = isIP(address);
  return (family === 4 || family === 6) && tailnet.check(address, family === 4 ? "ipv4" : "ipv6");
}

function addressForm(address: string) {
  return isIP(address) === 6 ? new URL("http://[" + address + "]/").hostname.slice(1, -1) : address;
}

export function currentIngress(debugLoopback: boolean, interfaces: Record<string, NetworkInterfaceInfo[] | undefined> = networkInterfaces()): ServerIngress | undefined {
  if (debugLoopback) return { kind: "debug-loopback", interface: "loopback", addresses: ["127.0.0.1"] };
  const candidates = Object.entries(interfaces).flatMap(([name, entries]) => {
    if (!/^Tailscale(?:[0-9]*|[ -].*)$/i.test(name)) return [];
    const addresses = [...new Set((entries ?? []).filter(entry => !entry.internal && tailnetAddress(entry.address))
      .map(entry => addressForm(entry.address)))].sort();
    return addresses.length ? [{ interface: name, addresses }] : [];
  });
  return candidates.length === 1 ? { kind: "tailscale", ...candidates[0]! } : undefined;
}

export function acceptsIngress(ingress: ServerIngress, socket: Pick<Socket, "localAddress" | "remoteAddress" | "localPort">, port: number) {
  const { localAddress, remoteAddress, localPort } = socket;
  if (!localAddress || !remoteAddress || localPort !== port || !ingress.addresses.includes(addressForm(localAddress))) return false;
  return ingress.kind === "debug-loopback" ? localAddress === "127.0.0.1" && remoteAddress === "127.0.0.1" : tailnetAddress(remoteAddress);
}

export async function verifyIngress(ingress: ServerIngress) {
  if (ingress.kind === "debug-loopback") return true;
  if (process.platform !== "win32") return false;
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = `$ErrorActionPreference = 'Stop'
    $connected = @(Get-NetIPInterface | Where-Object { $_.ConnectionState -eq 'Connected' })
    if (@($connected | Where-Object { $_.WeakHostReceive -ne 'Disabled' -or $_.WeakHostSend -ne 'Disabled' }).Count -gt 0) { '[]'; exit }
    $safe = @(Get-NetAdapter -IncludeHidden | Where-Object { $_.InterfaceDescription -like 'Tailscale Tunnel*' -and $_.Status -eq 'Up' } | ForEach-Object {
      $adapter = $_
      $protocols = @(Get-NetIPInterface -InterfaceIndex $adapter.ifIndex)
      if ($protocols.Count -gt 0 -and @($protocols | Where-Object { $_.WeakHostReceive -ne 'Disabled' }).Count -eq 0) { $adapter.Name }
    })
    ConvertTo-Json -InputObject $safe -Compress`;
  try {
    const { stdout } = await promisify(execFile)(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      { timeout: 6000, windowsHide: true, maxBuffer: 32768 });
    const adapters: unknown = JSON.parse(stdout);
    return Array.isArray(adapters) && adapters.includes(ingress.interface);
  } catch { return false; }
}
