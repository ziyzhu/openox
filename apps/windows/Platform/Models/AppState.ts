import { readFile } from "node:fs/promises";
import { Log, errorText } from "../../Diagnostics/Logging";
import { isMissing, jsonWrite } from "../../Runtime/Storage/StorageRoot";

export type AppRegionName = "global" | "china";

export type AppState = {
  format: 1;
  memoryIntentDisplays: number;
  region?: AppRegionName;
};

export function validateAppState(value: unknown): AppState {
  const state = value as Partial<AppState> | null;
  if (!state || state.format !== 1 || !Number.isInteger(state.memoryIntentDisplays) || state.memoryIntentDisplays! < 0 || state.memoryIntentDisplays! > 3 ||
    state.region !== undefined && state.region !== "global" && state.region !== "china") throw new Error("Invalid app state");
  return state as AppState;
}

export class AppStateStore {
  static readonly shared = new AppStateStore();
  private path?: string;
  value: AppState = { format: 1, memoryIntentDisplays: 0 };

  async open(path: string) {
    this.path = path;
    try { this.value = validateAppState(JSON.parse(await readFile(path, "utf8"))); }
    catch (error) {
      if (!isMissing(error)) Log.app.error(`AppState.load failed error=${errorText(error)}`);
      this.value = { format: 1, memoryIntentDisplays: 0 };
    }
  }

  async update(mutation: (state: AppState) => void) {
    const next = { ...this.value };
    mutation(next);
    if (JSON.stringify(next) === JSON.stringify(this.value)) return;
    validateAppState(next);
    if (!this.path) throw new Error("App state is not open");
    await jsonWrite(this.path, next);
    this.value = next;
  }
}
