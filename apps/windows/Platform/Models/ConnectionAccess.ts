import type { ProfileServer } from "../../Runtime/ProfileServer";
import type { ConnectionSettings } from "./ConnectionSettings";
import { errorType } from "../../Diagnostics/Logging";

export class ConnectionAccess {
  private write = Promise.resolve<unknown>(undefined);
  private revision = 0;
  private allowed = false;

  constructor(private readonly settings: ConnectionSettings, private readonly server: ProfileServer,
    private readonly log: (event: string, details?: object) => void) {}

  get allowsConnections() { return this.allowed; }

  async load() {
    try { this.allowed = await this.settings.load(); }
    catch (error) { this.log("profileServer.settingsUnavailable", { errorType: errorType(error) }); }
  }

  reconcile() { this.server.reconcile(this.allowed); }

  set(allowed: boolean, active: () => boolean) {
    const revision = ++this.revision;
    if (!allowed) this.server.stop();
    const task = this.write.then(async () => {
      try { await this.settings.save(allowed); }
      catch (error) {
        this.log("profileServer.settingsSaveFailed", { allowed });
        throw error;
      }
      this.allowed = allowed;
      if (revision === this.revision && allowed && active()) this.server.reconcile(true);
    });
    this.write = task.catch(() => {});
    return task;
  }

  stop() { this.server.stop(); }
  flush() { return this.write; }
}
