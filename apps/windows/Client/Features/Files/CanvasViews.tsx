import { useEffect, useRef } from "react";
import { call, errorText } from "../../OxClient";

export function Canvas({ url, name }: { url: string; name: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const token = new URL(url).pathname.split("/")[1];
    let count = 0;
    const listener = (event: MessageEvent) => {
      const owner = frame.current?.contentWindow;
      const input = event.data;
      if (!owner || event.source !== owner || input?.token !== token || input.type !== "ox-canvas-request" ||
        typeof input.id !== "string" || typeof input.function !== "string") return;
      const answer = (fields: object) => { if (frame.current?.contentWindow === owner) owner.postMessage({ ...fields, token, id: input.id, type: "ox-canvas-response" }, "*"); };
      if (count >= 4) { answer({ ok: false, error: "Too many service actions are pending" }); return; }
      let args: unknown;
      try {
        const json = typeof input.arguments === "string" ? input.arguments : JSON.stringify(input.arguments);
        if (!json || json.length > 1048576) throw new Error("Invalid size");
        args = JSON.parse(json);
      } catch { answer({ ok: false, error: "Invalid service arguments" }); return; }
      count++;
      void call("canvasService", { token, name: input.function, args }).then(value => answer({ ok: true, value }),
        error => answer({ ok: false, error: errorText(error) })).finally(() => { count--; });
    };
    addEventListener("message", listener);
    return () => {
      removeEventListener("message", listener);
      void call("canvasClose", { token }).catch(() => {});
    };
  }, [url]);
  return <iframe src={url} title={name} sandbox="allow-scripts" ref={frame} />;
}
