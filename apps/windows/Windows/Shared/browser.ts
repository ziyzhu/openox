export type BrowserMode = "browse" | "login" | "handoff" | "inspection";
export type BrowserWebsite = { domain: string; name: string; url: string; icon?: string };
export type BrowserDownload = { id: string; name: string; progress?: number };
export type BrowserState = {
  mode: BrowserMode; url: string; loading: boolean; progress: number; back: boolean; forward: boolean;
  content: { kind: "page" } | { kind: "start"; websites: BrowserWebsite[] } | { kind: "failed"; message: string };
  addressError?: string; downloads: BrowserDownload[];
};
export type BrowserCommand = { type: "ready" | "back" | "forward" | "reload" | "stop" | "done" | "cancel" } |
  { type: "navigate"; address: string } | { type: "more"; x: number; y: number } | { type: "cancelDownload"; id: string };
export interface BrowserBridge {
  send(command: BrowserCommand): void;
  subscribe(listener: (state: BrowserState) => void): () => void;
  focusAddress(listener: () => void): () => void;
}
