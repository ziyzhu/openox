import { serviceDestination, type ServiceOrigin } from "../Service";
import type { FrameService } from "./BrowserSession";

export function matchesFrame(origin: string, domain: string) {
  try { serviceDestination(origin, domain); return true; } catch { return false; }
}

export function frameService(origins: readonly ServiceOrigin[], attached: ReadonlySet<string>): FrameService {
  const web = origins.filter(item => item.view.kind === "web" && item.manifest)
    .sort((a, b) => b.view.id.length - a.view.id.length);
  return origin => {
    const match = web.find(item => matchesFrame(origin, item.manifest!.domain));
    return { serviceID: match?.view.id ?? null, attached: !!match && attached.has(match.view.id) };
  };
}
