import { useEffect, useState } from "react";
import { prefersStill } from "./Surfaces";

export const mark = 0b0110_0110_1111_1001;

function nextLoader(value: number) {
  let updated = 0;
  for (let i = 0; i < 16; i++) {
    const key = (((value >> ((i + 15) % 16)) & 1) << 2) | (((value >> i) & 1) << 1) | ((value >> ((i + 1) % 16)) & 1);
    if ((75 >> key) & 1) updated |= 1 << i;
  }
  return updated;
}

export function Cells({ size = 28, animated = false, muted = false }: { size?: number; animated?: boolean; muted?: boolean }) {
  const [value, setValue] = useState(mark);
  useEffect(() => {
    if (!animated) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden" || prefersStill()) return;
      setValue(nextLoader);
    }, 150);
    return () => clearInterval(timer);
  }, [animated]);
  return <span className="cells" data-muted={muted || undefined} data-animated={animated || undefined} style={{ width: size, height: size }} aria-hidden="true">
    {Array.from({ length: 16 }, (_, index) => <i key={index} style={{ opacity: (value >> index) & 1 }} />)}
  </span>;
}
