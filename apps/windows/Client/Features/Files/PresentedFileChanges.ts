import { useEffect, useRef } from "react";
import { call } from "../../OxClient";

export function usePresentedFileChange(path: string | undefined, profile: string | undefined, action: () => void) {
  const changed = useRef(action);
  changed.current = action;
  useEffect(() => {
    if (!path) return;
    const stop = window.ox.subscribe(event => { if (event.type === "fileChanged" && event.path === path) changed.current(); });
    void call("fileWatch", { path, profile }).catch(() => undefined);
    return () => { stop(); void call("fileWatch", null).catch(() => undefined); };
  }, [path, profile]);
}
