import type { ComponentProps, CSSProperties } from "react";

export function ShimmerText({ text, lineLimit = 3, ...props }: { text: string; lineLimit?: number } & Omit<ComponentProps<"span">, "children">) {
  return <span className="shimmer-text" style={{ "--shimmer-lines": lineLimit } as CSSProperties} {...props}><span key={text}>{text}</span></span>;
}
