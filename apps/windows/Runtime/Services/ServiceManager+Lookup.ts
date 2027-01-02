import type { Repository } from "./Repository/Repository";
import { webURL, webAddress } from "./Service";
import { preferenceDomain, type ServiceNames } from "./ServicePreferences";

export function resolveService(repository: Repository, domain: string) {
  const input = domain.trim().toLowerCase().replace(/^ios:/, "device:");
  let name = input;
  if (webAddress(input)) name = webURL(input).hostname;
  const matches = repository.origins().filter(item => item.view.id === "web:" + name || item.view.id === "api:" + name);
  const origin = repository.current(input) ?? (matches.length === 1 ? matches[0] : matches.length ? undefined : repository.current("mcp:" + name));
  if (!origin) throw new Error("Choose an available service by its domain or qualified ID.");
  return origin;
}

export function resolveServiceUpdate(repository: Repository, names: ServiceNames, domain: string) {
  const identifier = domain.trim().toLowerCase();
  const active = repository.origins();
  const exact = repository.current(identifier.replace(/^ios:/, "device:")) ?? active.find(({ view }) => preferenceDomain(view) === identifier);
  if (exact) return exact;
  const matches = active.filter(({ view }) => view.kind === "mcp" &&
    (names.name(view).toLowerCase() === identifier || new URL(view.url!).hostname === identifier));
  if (matches.length !== 1) throw new Error(matches.length ? "Multiple MCP services match. Use the assigned domain." : "Choose an existing service by domain.");
  return matches[0]!;
}
