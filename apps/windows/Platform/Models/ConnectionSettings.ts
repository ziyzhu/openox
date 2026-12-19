import { readFile, rm } from "node:fs/promises";
import { jsonWrite, isMissing } from "../../Runtime/Storage/StorageRoot";

export class ConnectionSettings {
  constructor(private readonly path: string) {}

  async load(): Promise<boolean> {
    try {
      const data = JSON.parse(await readFile(this.path, "utf8"));
      if (data?.format !== 1 || typeof data.allowConnections !== "boolean") throw new Error("Invalid connection settings");
      return data.allowConnections;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async save(allowConnections: boolean) {
    try { await jsonWrite(this.path, { format: 1, allowConnections }); }
    catch (error) {
      if (allowConnections) throw error;
      await rm(this.path, { force: true });
    }
  }
}
