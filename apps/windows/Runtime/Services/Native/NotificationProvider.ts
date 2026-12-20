import { Notification } from "electron";
import { join } from "node:path";
import { jsonWrite, readJson } from "../../Storage/StorageRoot";

type ScheduledNotification = { at: number; title: string; body: string; conversation?: string };

export class NotificationProvider {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly path: string;

  constructor(profileRoot: string, private readonly log: (event: string, data?: object) => void, private readonly open: (conversation?: string) => void) {
    this.path = join(profileRoot, "windows-notifications.json");
  }

  private records() { return readJson<Record<string, ScheduledNotification>>(this.path, {}); }

  async restore() {
    for (const [id, record] of Object.entries(await this.records())) this.arm(id, record);
  }

  async invoke(action: string, id: string, text: (key: string) => string, options: Record<string, unknown>, conversation?: string) {
    const records = await this.records();
    if (action === "cancel") {
      const key = text("id");
      clearTimeout(this.timers.get(key));
      this.timers.delete(key);
      delete records[key];
      await jsonWrite(this.path, records);
      return null;
    }
    const schedule = options.schedule as { type?: string; seconds?: number; dateTime?: string } | undefined;
    const at = schedule?.type === "relative" ? Date.now() + Number(schedule.seconds) * 1000 : Date.parse(schedule?.dateTime ?? "");
    if (!text("title") || !Number.isFinite(at) || at <= Date.now()) throw new Error("Enter a title and future date");
    records[id] = { at, title: text("title"), body: text("body"), conversation };
    await jsonWrite(this.path, records);
    this.arm(id, records[id]!);
    return { id, fireAt: new Date(at).toISOString() };
  }

  private arm(id: string, record: ScheduledNotification) {
    this.timers.set(id, setTimeout(() => {
      if (record.at > Date.now() + 1000) { this.arm(id, record); return; }
      this.timers.delete(id);
      if (Notification.isSupported()) {
        const notice = new Notification({ title: record.title, body: record.body });
        notice.on("click", () => this.open(record.conversation));
        notice.show();
      }
      void this.records().then(records => { delete records[id]; return jsonWrite(this.path, records); })
        .catch(() => this.log("notification.persistFailed", { id }));
    }, Math.max(10, Math.min(2_147_000_000, record.at - Date.now()))));
  }

  close() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
