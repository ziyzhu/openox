import type { Desktop } from "../Windows/Shared/contracts";

declare global { interface Window { ox: Desktop } }

export const call = window.ox.invoke;
export async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); return; } catch {}
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  const copied = document.execCommand("copy");
  area.remove();
  if (!copied) throw new Error("Ox couldn't copy to the clipboard. Try again.");
}
export const errorText = (error: unknown) => {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
  return /getaddrinfo|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|^(?:TypeError: )?fetch failed$/.test(message) ? "Ox couldn't reach the server. Check the address and that the server is running." : message;
};
export const readableBytes = (size: number) => size >= 1024 * 1024 ? (size / (1024 * 1024)).toFixed(1) + " MB" : size >= 1024 ? Math.round(size / 1024) + " KB" : size + " B";
