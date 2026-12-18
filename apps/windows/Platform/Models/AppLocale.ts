import { Log } from "../../Diagnostics/Logging";
import type { AppRegionName } from "./AppState";

export type AppLanguage = "system" | "en" | "zh-Hans";

export class AppLocale {
  static readonly shared = new AppLocale();
  language: AppLanguage = "system";
  private system = "en-US";

  configure(language: string, system: string) {
    const next: AppLanguage = language === "en" || language === "zh-Hans" ? language : "system";
    if (next === this.language && system === this.system) return;
    this.language = next;
    this.system = system;
    Log.app.info(`AppLocale ready language=${next} locale=${this.locale}`);
  }

  get locale() {
    return this.language === "system" ? this.system : this.language;
  }

  serviceLocale(region: AppRegionName): string | undefined {
    if (this.language === "system" && region === "china") return "zh-Hans";
    const code = new Intl.Locale(this.locale).language;
    if (code === "en") return undefined;
    return code === "zh" ? "zh-Hans" : this.locale;
  }
}
