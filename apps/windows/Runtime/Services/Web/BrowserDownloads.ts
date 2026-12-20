import type { DownloadItem } from "electron";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Log, errorText } from "../../../Diagnostics/Logging";
import { downloadName } from "../../Files/FileSystemFunctions";

export type SaveDownload = (conversation: string, name: string, data: Uint8Array) => Promise<string>;
type Report = (fields: Record<string, unknown>) => void;
type Active = { name: string; item: DownloadItem; url: string };

const maximumBytes = 512 * 1024 * 1024;
const maximumActive = 4;

export class BrowserDownloads {
  private readonly active = new Map<string, Active>();

  constructor(private readonly owner: string, private readonly save: SaveDownload, private readonly report: Report, private readonly changed: () => void,
    private readonly check: (url: string) => void) {}

  get size() { return this.active.size; }

  get progress() {
    const total = this.items.reduce((sum, item) => sum + item.getTotalBytes(), 0);
    return total ? this.items.reduce((sum, item) => sum + item.getReceivedBytes(), 0) / total : undefined;
  }

  get entries() {
    return [...this.active].map(([id, { name, item }]) => ({ id, name, progress: item.getTotalBytes() ? item.getReceivedBytes() / item.getTotalBytes() : undefined }));
  }

  private get items() { return [...this.active.values()].map(entry => entry.item); }

  cancel(id: string) { this.active.get(id)?.item.cancel(); }

  accept(item: DownloadItem) {
    const url = item.getURL();
    const source = url.startsWith("blob:") ? url.slice(5) : url;
    const name = downloadName(item.getFilename());
    const downloadId = randomUUID();
    const details = { url: source, suggestedFilename: name, downloadId };
    try {
      if (!source.startsWith("data:")) this.check(source);
      if (this.active.size >= maximumActive) throw new Error("The page has too many downloads in progress.");
      if (item.getTotalBytes() > maximumBytes) throw new Error("The file is larger than 512 MB.");
    } catch (error) {
      this.report({ ...details, disposition: "rejected", failure: errorText(error) });
      return false;
    }
    const folder = join(tmpdir(), "OpenOx", "downloads", downloadId);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "file");
    item.setSavePath(file);
    this.active.set(downloadId, { name, item, url: source });
    this.report({ ...details, disposition: "started" });
    this.changed();
    let failure: string | undefined;
    item.on("updated", () => {
      if (item.getReceivedBytes() > maximumBytes) { failure = "The file is larger than 512 MB."; item.cancel(); }
      this.changed();
    });
    item.once("done", (_event, state) => {
      void (async () => {
        if (state !== "completed") {
          const cancelled = state === "cancelled" && !failure;
          this.report({ ...details, disposition: cancelled ? "cancelled" : "failed", ...cancelled ? {} : { failure: failure ?? "The download was interrupted." } });
          return;
        }
        const data = await readFile(file);
        const saved = await this.save(this.owner, name, data);
        Log.webView.info(`BrowserDownloads.saved conversation=${this.owner} bytes=${data.byteLength}`);
        this.report({ ...details, disposition: "saved", file: saved, bytes: data.byteLength });
      })().catch(error => {
        Log.webView.warning(`BrowserDownloads.save failed error=${errorText(error)}`);
        this.report({ ...details, disposition: "failed", failure: errorText(error) });
      }).finally(() => {
        this.active.delete(downloadId);
        this.changed();
        return rm(folder, { recursive: true, force: true });
      }).catch(() => {});
    });
    return true;
  }
}
