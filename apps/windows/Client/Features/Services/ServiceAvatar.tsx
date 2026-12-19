import { useState, type ReactNode } from "react";
import { Globe2 } from "lucide-react";
import { serviceTint } from "./ServiceTint";

export function ServiceAvatar({ icon, size, fallback, id }: { icon?: string; size: number; fallback?: ReactNode; id?: string }) {
  const [failed, setFailed] = useState<string>();
  const shown = icon && failed !== icon ? icon : undefined;
  return <span className="site-avatar" style={{ width: size, height: size, ...(!shown && id ? { background: serviceTint(id), color: "#fff" } : {}) }} data-empty={!shown || undefined} data-tinted={!shown && id ? true : undefined} aria-hidden="true">
    {shown ? <img src={shown} alt="" width={size} height={size} loading="lazy" draggable={false} onError={() => setFailed(shown)} /> : fallback ?? <Globe2 size={Math.round(size * 0.6)} />}
  </span>;
}
