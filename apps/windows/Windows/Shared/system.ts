import { win32 } from "node:path";

const system = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");

export const powershell = win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
export const registry = win32.join(system, "reg.exe");
