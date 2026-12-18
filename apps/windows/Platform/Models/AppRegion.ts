import { Log, errorText } from "../../Diagnostics/Logging";
import { AppStateStore, type AppRegionName } from "./AppState";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const detectionURL = "https://cloudflare.com/cdn-cgi/trace";

export class AppRegion {
  static readonly shared = new AppRegion();
  region: AppRegionName = "global";
  onChange: () => void = () => {};
  private refreshing?: Promise<void>;
  private started = false;
  private fetcher?: Fetcher;

  start(locale: string, fetcher?: Fetcher) {
    if (this.started) return;
    this.started = true;
    const stored = AppStateStore.shared.value.region;
    this.region = stored ?? (locale.toUpperCase().endsWith("-CN") ? "china" : "global");
    Log.app.info(`AppRegion ready region=${this.region} source=${stored ? "cached-network" : "locale-fallback"}`);
    this.fetcher = fetcher;
    if (fetcher) void this.refresh();
  }

  refresh() {
    if (!this.fetcher) return Promise.resolve();
    this.refreshing ??= this.detectAndStore().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  static parse(body: string): AppRegionName | undefined {
    const location = body.split(/\r?\n/).find(line => line.startsWith("loc="))?.slice(4).toUpperCase();
    return location?.length === 2 ? location === "CN" ? "china" : "global" : undefined;
  }

  private async detectAndStore() {
    const detected = await this.detect(this.fetcher!);
    if (!detected) {
      Log.app.warning(`AppRegion detection failed; keeping=${this.region}`);
      return;
    }
    const previous = this.region;
    this.region = detected;
    try { await AppStateStore.shared.update(state => { state.region = detected; }); }
    catch (error) { Log.app.error(`AppRegion.save failed error=${errorText(error)}`); }
    Log.app.info(`AppRegion detected region=${detected} changed=${previous !== detected}`);
    if (previous !== detected) this.onChange();
  }

  private async detect(fetcher: Fetcher) {
    try {
      const response = await fetcher(detectionURL, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (response.status !== 200) return undefined;
      const body = await response.text();
      return body.length <= 8192 ? AppRegion.parse(body) : undefined;
    } catch { return undefined; }
  }
}
