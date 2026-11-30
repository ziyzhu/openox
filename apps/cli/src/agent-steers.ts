import { agentLog } from "./agent-log.ts";
import type { PiProcess, PiRecord } from "./agent-pi.ts";

type Image = { type: string; data: string; mimeType: string };
type Steer = { id?: string; message: string; images?: Image[] };
type Drain = "open" | "closed";
type Watch = { started: string[]; awaiting?: { text: string; resolve: (drained: boolean) => void } };
type Running = () => PiProcess | undefined;

export class SteerQueue {
  private readonly conversation: string;
  private sent: Steer[] = [];
  private drain: Drain = "closed";
  private watch?: Watch;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(conversation: string) {
    this.conversation = conversation;
  }

  send(running: Running, steer: Steer): Promise<{ disposition: string }> {
    return this.serialize(async () => {
      const pi = running();
      if (!pi) return { disposition: "idle" };
      const data = await pi.command<{ disposition?: string } | undefined>("steer", { message: steer.message, images: steer.images });
      const disposition = data?.disposition ?? "queued";
      if (disposition === "queued") this.sent.push(steer);
      return { disposition };
    });
  }

  withdraw(running: Running, ids: string[]): Promise<{ withdrawn: string[] }> {
    return this.serialize(async () => {
      const pi = running();
      const requested = new Set(ids);
      if (!pi || !this.sent.some((steer) => steer.id !== undefined && requested.has(steer.id))) return { withdrawn: [] };
      const watch: Watch = { started: [] };
      this.watch = watch;
      try {
        const cleared = await pi.command<{ steering?: string[]; followUp?: string[] } | undefined>("clear_queue");
        const texts = cleared?.steering ?? [];
        const queued = this.sent.slice(Math.max(0, this.sent.length - texts.length));
        this.sent = [];
        const drained = texts.length > 0 && await this.drained(watch, texts[0]!);
        if (drained) queued.shift();
        const withdrawn = queued.flatMap((steer) => steer.id !== undefined && requested.has(steer.id) ? [steer.id] : []);
        const restored = await this.restore(running, queued.filter((steer) => steer.id === undefined || !requested.has(steer.id)), cleared?.followUp ?? []);
        agentLog("steer.withdraw", { conversation: this.conversation, requested: ids.length, withdrawn: withdrawn.length, cleared: texts.length, drained, restored });
        return { withdrawn };
      } finally {
        if (this.watch === watch) this.watch = undefined;
      }
    });
  }

  observe(record: PiRecord): void {
    if (record.type === "agent_start" || record.type === "turn_end") this.drain = "open";
    else if (record.type === "agent_end") this.close();
    else if (record.type === "message_start") {
      const message = record.message as { role?: unknown; content?: unknown } | undefined;
      if (message?.role === "assistant") this.close();
      else if (message?.role === "user") this.started(contentText(message.content));
    }
  }

  reset(): void {
    this.sent = [];
    this.close();
  }

  private async restore(running: Running, steers: Steer[], followUps: string[]): Promise<number> {
    let restored = 0;
    for (const steer of steers) {
      const pi = running();
      if (!pi) break;
      await pi.command("steer", { message: steer.message, images: steer.images });
      this.sent.push(steer);
      restored += 1;
    }
    for (const message of followUps) await running()?.command("follow_up", { message });
    return restored;
  }

  private drained(watch: Watch, text: string): boolean | Promise<boolean> {
    if (watch.started.includes(text)) return true;
    if (this.drain === "closed") return false;
    return new Promise((resolve) => { watch.awaiting = { text, resolve }; });
  }

  private started(text: string): void {
    const watch = this.watch;
    if (!watch) return;
    watch.started.push(text);
    if (watch.awaiting?.text !== text) return;
    watch.awaiting.resolve(true);
    watch.awaiting = undefined;
  }

  private close(): void {
    this.drain = "closed";
    this.watch?.awaiting?.resolve(false);
    if (this.watch) this.watch.awaiting = undefined;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => {});
    return result;
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: { type?: unknown; text?: unknown }) => block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("");
}
