import { contextBridge, ipcRenderer } from "electron";
import type { BrowserBridge, BrowserState } from "../Shared/browser";

const bridge: BrowserBridge = {
  send: command => ipcRenderer.send("ox:browser", command),
  subscribe(listener) {
    const receive = (_event: Electron.IpcRendererEvent, state: BrowserState) => listener(state);
    ipcRenderer.on("ox:browser-state", receive);
    return () => ipcRenderer.removeListener("ox:browser-state", receive);
  },
  focusAddress(listener) {
    ipcRenderer.on("ox:browser-address", listener);
    return () => ipcRenderer.removeListener("ox:browser-address", listener);
  },
};
contextBridge.exposeInMainWorld("oxBrowser", bridge);
