import catalog from "../../../shared/Resources/Localizations/Localizable.xcstrings";
import windows from "../Resources/zh-Hans.json";

type Unit = { stringUnit?: { value?: string }; variations?: { plural?: Record<string, { stringUnit?: { value?: string } }> } };
export type AppLanguage = "system" | "en" | "zh-Hans";
export const appLanguages: [AppLanguage, string][] = [["system", "System"], ["en", "English"], ["zh-Hans", "简体中文"]];

const entries = (catalog as { strings: Record<string, { localizations?: Record<string, Unit> }> }).strings;
let chinese = false;

export function applyLanguage(language: string) {
  chinese = language === "zh-Hans" || language === "system" && navigator.language.toLowerCase().startsWith("zh");
  document.documentElement.lang = chinese ? "zh-Hans" : "en";
}

function translated(value: string, count?: number) {
  if (!chinese) return value;
  const known = (windows as Record<string, string>)[value];
  if (known !== undefined) return known;
  const unit = entries[value]?.localizations?.["zh-Hans"];
  const plural = unit?.variations?.plural;
  if (plural) return (count === 1 ? plural.one : undefined)?.stringUnit?.value ?? plural.other?.stringUnit?.value ?? value;
  return unit?.stringUnit?.value ?? value;
}

export function t(value: string, ...values: (string | number)[]) {
  const count = values.find(item => typeof item === "number");
  let next = 0;
  return translated(value, count).replace(/%(?:(\d+)\$)?(?:lld|ld|d|@|f|s)/g, (_, position?: string) => String(values[position ? Number(position) - 1 : next++] ?? ""));
}

export function appLocale() {
  return chinese ? "zh-Hans" : navigator.language.toLowerCase().startsWith("zh") ? "en" : navigator.language;
}
