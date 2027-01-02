import { useEffect, useRef } from "react";

const maximumSeconds = 5;
const policy = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:\">";

export function WebSnapshot({ html, width, height, scale, onReady, onFail }: { html: string; width: number; height: number; scale: number; onReady: () => void; onFail: () => void }) {
  const timeout = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    timeout.current = setTimeout(onFail, maximumSeconds * 1000);
    return () => clearTimeout(timeout.current);
  }, [html]);
  return <iframe className="web-snapshot" sandbox="" srcDoc={policy + html} title="" aria-hidden="true" tabIndex={-1} onLoad={() => { clearTimeout(timeout.current); onReady(); }}
    style={{ width, height, transform: `scale(${scale})` }} />;
}
