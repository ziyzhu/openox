import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { AppEvent, Call, Calls, CallResult, Desktop } from "../Shared/contracts";

async function invoke<K extends Call>(call: K, input: Calls[K][0]): Promise<Calls[K][1]> {
  const result = await ipcRenderer.invoke("ox:call", call, input) as CallResult;
  if (result.ok) return result.value as never;
  throw new Error(result.error.message);
}

const desktop: Desktop = {
  invoke: async (call, input) => {
    if (call === "attachmentImport") throw new Error("Choose a file to attach it.");
    return invoke(call, input);
  },
  attach: async (file, profileID) => {
    const path = webUtils.getPathForFile(file);
    return path ? invoke("attachmentImport", { path, profileID })
      : invoke("attachmentPaste", { name: file.name || "Image.png", mime: file.type, bytes: await file.arrayBuffer(), profileID });
  },
  subscribe(listener) {
    const receive = (_event: Electron.IpcRendererEvent, update: AppEvent) => listener(update);
    ipcRenderer.on("ox:event", receive);
    return () => ipcRenderer.removeListener("ox:event", receive);
  },
  setWindowTheme: theme => ipcRenderer.send("ox:window-theme", theme),
};
contextBridge.exposeInMainWorld("ox", desktop);
