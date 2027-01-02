import { Temporal } from "@js-temporal/polyfill";
import type { JsonObject } from "@earendil-works/pi-durable";
import { compatibilityConversationID, parseCompatibilityConversationID } from "@openox/agent";
import type { DurableRuntime } from "../Durable/DurableRuntime";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { ModelChoice, Schedule, ScheduleRecurrence } from "../../Windows/Shared/contracts";
import { jsonWrite, readJson, validID, newID } from "../Storage/StorageRoot";

type Empty = Record<string, never>;
type RecordState = { active: Empty } | { running: { _0: string } } | { paused: Empty } | { completed: Empty } | { expired: Empty };
type ScheduleRecord = JsonObject & {
  id: string; profileID: string; name: string; prompt: string; services: string[]; createdAt: string;
  recurrence: ScheduleRecurrence; state: RecordState; nextFireAt?: string; lastRunAt?: string; lastChatID?: string;
  lastOutcome?: { succeeded: Empty } | { cancelled: Empty } | { failed: { _0: string } };
  condition?: string; deadline?: string; conversationID?: string; legacyInvocation?: JsonObject;
};
type Document = { revision: number; records: Record<string, JsonObject>; legacyImported: boolean; host: string };
export type ScheduleToolName = "create" | "complete" | "list" | "delete" | "enable" | "run";
export type ScheduleToolInput = { purpose: string; id?: string; enabled?: boolean; name?: string; prompt?: string;
  frequency?: ScheduleRecurrence["type"]; fireAt?: string; intervalSeconds?: number; hour?: number; minute?: number;
  weekday?: string; timeZone?: string; condition?: string; deadline?: string; conversation?: "current" | "new"; services?: string[] };
const isoDate = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const timestamp = (value?: string) => value ? Date.parse(value) : undefined;
const unsupported = (record: ScheduleRecord) => !!record.legacyInvocation;
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export function expandedIntent(record: { prompt: string; condition?: string }) {
  if (!record.condition) return record.prompt;
  return `${record.prompt}

This is a scheduled condition check. Stop condition: ${record.condition}
Check the condition now. If it is true, perform the requested final action and call ox.schedule.complete({ purpose: "Condition met" }).
If it is false, finish this check without completing the schedule; Ox will check again later. Do not sleep or poll inside this run.`;
}

function scheduleResult(record: ScheduleRecord) {
  const repeat = record.recurrence;
  const time = (hour: number, minute: number) => [hour, minute].map(part => String(part).padStart(2, "0")).join(":");
  const recurrence = repeat.type === "once" ? `once at ${repeat.fireAt}` : repeat.type === "interval" ? `every ${repeat.seconds} seconds` :
    repeat.type === "weekly" ? `weekly on weekday ${repeat.weekday} at ${time(repeat.hour, repeat.minute)} ${repeat.timeZone}` : `daily at ${time(repeat.hour, repeat.minute)} ${repeat.timeZone}`;
  const outcome = record.lastOutcome;
  return { id: record.id, name: record.name, prompt: record.prompt, condition: record.condition, deadline: record.deadline,
    conversationId: record.conversationID, status: Object.keys(record.state)[0], enabled: "active" in record.state || "running" in record.state,
    recurrence, nextFireAt: record.nextFireAt, lastRunAt: record.lastRunAt, lastConversationId: record.lastChatID,
    lastOutcome: outcome ? Object.keys(outcome)[0] : undefined, lastError: outcome && "failed" in outcome ? outcome.failed._0 : undefined };
}

function nextOccurrence(recurrence: ScheduleRecurrence, now: number) {
  if (recurrence.type === "once") {
    const next = Date.parse(recurrence.fireAt);
    return next > now ? next : undefined;
  }
  if (recurrence.type === "interval") {
    if (!Number.isInteger(recurrence.seconds) || recurrence.seconds < 30 || recurrence.seconds > 31_536_000) throw new Error("Choose an interval between 30 seconds and one year.");
    return now + recurrence.seconds * 1000;
  }
  if (!["daily", "weekly"].includes(recurrence.type) || !Number.isInteger(recurrence.hour) || recurrence.hour < 0 || recurrence.hour > 23 ||
    !Number.isInteger(recurrence.minute) || recurrence.minute < 0 || recurrence.minute > 59 ||
    (recurrence.type === "weekly" && (!Number.isInteger(recurrence.weekday) || recurrence.weekday < 1 || recurrence.weekday > 7))) {
    throw new Error("Choose a valid local time and weekday.");
  }
  const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(recurrence.timeZone).toPlainDate();
  for (let offset = 0; offset <= 7; offset++) {
    const day = today.add({ days: offset });
    if (recurrence.type === "weekly" && day.dayOfWeek % 7 + 1 !== recurrence.weekday) continue;
    const target = day.toPlainDateTime({ hour: recurrence.hour, minute: recurrence.minute });
    const first = target.toZonedDateTime(recurrence.timeZone, { disambiguation: "earlier" });
    const occurrence = first.toPlainDateTime().equals(target) ? first : first.getTimeZoneTransition("next");
    if (occurrence && occurrence.epochMilliseconds > now) return occurrence.epochMilliseconds;
  }
  return undefined;
}

function present(record: ScheduleRecord, model?: ModelChoice): Schedule {
  const last = record.lastOutcome;
  return { id: record.id, name: record.name, prompt: record.prompt, next: timestamp(record.nextFireAt),
    recurrence: record.recurrence, condition: record.condition, deadline: timestamp(record.deadline),
    enabled: "active" in record.state || "running" in record.state, model, readOnly: unsupported(record),
    status: last && "failed" in last ? last.failed._0 : Object.keys(record.state)[0] };
}

export class Schedules {
  private migrationFailure?: Error;
  private models: Record<string, ModelChoice> = {};
  private completedRuns = new Map<string, string>();

  constructor(private runtime: DurableRuntime, private profileID: string, private host: string, private modelPath: string) {}

  private async read() {
    if (this.migrationFailure) throw this.migrationFailure;
    return this.runtime.command<Document>({ action: "schedulesRead" });
  }
  private save(doc: Document) { return this.runtime.command<Document>({ action: "schedulesReplace", revision: doc.revision, records: doc.records, host: this.host }); }
  private records(doc: Document) { return Object.values(doc.records) as ScheduleRecord[]; }

  async open() {
    try {
      await this.runtime.command({ action: "schedulesRecover" });
      this.models = await readJson(this.modelPath, {});
      await this.adopt();
    }
    catch (error) {
      Log.app.error(`Schedules.open failed profile=${this.profileID} error=${errorText(error)}`);
      this.migrationFailure = new Error("Schedules could not be opened. The schedule data is still in this Profile.", { cause: error });
      throw this.migrationFailure;
    }
  }

  private async adopt() {
    const doc = await this.read();
    let changed = doc.host !== this.host;
    for (const record of this.records(doc)) {
      if ("running" in record.state) {
        record.state = { paused: {} };
        record.lastOutcome = { failed: { _0: "The previous run was interrupted. Review its conversation before resuming." } };
        changed = true;
      } else if (doc.host !== this.host && "active" in record.state) record.state = { paused: {} };
    }
    if (changed) await this.save(doc);
  }


  private async saveModels(models: Record<string, ModelChoice>) {
    await jsonWrite(this.modelPath, models);
    this.models = models;
  }

  private record(input: Schedule, previous?: ScheduleRecord, legacy = false): ScheduleRecord {
    const id = input.id?.toUpperCase() || newID();
    const name = input.name.trim().slice(0, 500);
    const prompt = input.prompt.trim();
    if (!validID(id) || !name || !prompt || prompt.length > 10_000) {
      throw new Error("Enter a name, prompt and valid scheduled time.");
    }
    const seconds = (input.interval ?? 0) / 1000;
    const repeat = input.recurrence ?? (seconds ? { type: "interval", seconds } : { type: "once", fireAt: isoDate(input.next ?? NaN) });
    const recurrence = repeat.type === "once" ? { ...repeat, fireAt: isoDate(Date.parse(repeat.fireAt)) } : repeat;
    const now = Date.now();
    const future = nextOccurrence(recurrence, now);
    const next = legacy ? input.next : future;
    const condition = input.condition?.trim();
    if (next === undefined || !Number.isSafeInteger(next) || (input.deadline !== undefined && (!Number.isSafeInteger(input.deadline) || input.deadline <= next)) ||
      (condition && (condition.length > 10_000 || recurrence.type === "once" || input.deadline === undefined))) {
      throw new Error("Choose a future run time. A stop condition requires a recurring schedule and a deadline after its next run.");
    }
    const record: ScheduleRecord = { ...previous, id, profileID: this.profileID.toUpperCase(), name, prompt,
      services: previous?.services ?? [], createdAt: previous?.createdAt ?? isoDate(Date.now()),
      recurrence, nextFireAt: isoDate(next), state: input.enabled ? { active: {} } : { paused: {} } };
    if (condition) record.condition = condition; else delete record.condition;
    if (input.deadline !== undefined) record.deadline = isoDate(input.deadline); else delete record.deadline;
    return record;
  }

  async list() {
    const items = this.records(await this.read()).map(record => present(record, this.models[record.id.toUpperCase()]))
      .sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity));
    return { items };
  }

  async agentList() { return this.records(await this.read()).map(scheduleResult); }

  async agentCreate(input: ScheduleToolInput, conversation: string) {
    const doc = await this.read();
    const clock = { hour: input.hour!, minute: input.minute!, timeZone: input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
    let recurrence: ScheduleRecurrence;
    switch (input.frequency) {
    case "once": recurrence = { type: "once", fireAt: input.fireAt! }; break;
    case "interval": recurrence = { type: "interval", seconds: input.intervalSeconds! }; break;
    case "daily": recurrence = { type: "daily", ...clock }; break;
    case "weekly": recurrence = { type: "weekly", ...clock, weekday: weekdays.indexOf(input.weekday ?? "") + 1 }; break;
    default: throw new Error("Choose a schedule frequency.");
    }
    const record = this.record({ id: "", name: input.name!, prompt: input.prompt!, recurrence,
      condition: input.condition, deadline: input.deadline === undefined ? undefined : Date.parse(input.deadline), enabled: true });
    record.services = input.services ?? [];
    if (input.conversation === "current") record.conversationID = this.conversationIdentity(conversation);
    doc.records[record.id] = record;
    await this.save(doc);
    return scheduleResult(record);
  }

  async enable(id: string, enabled: boolean) {
    const doc = await this.read();
    const record = this.records(doc).find(item => item.id.toUpperCase() === id.toUpperCase());
    if (!record) throw new Error("That schedule no longer exists.");
    if (this.completedRuns.has(record.id)) throw new Error("Wait for the active schedule to finish.");
    const running = "running" in record.state;
    const stop = !enabled && running && record.lastChatID ? this.conversationKey(record.lastChatID) : undefined;
    if (enabled && !running) {
      const next = nextOccurrence(record.recurrence, Date.now());
      if (unsupported(record) || next === undefined || next >= (timestamp(record.deadline) ?? Infinity)) throw new Error("The schedule has no usable future run time.");
      record.nextFireAt = isoDate(next);
      record.state = { active: {} };
    } else if (!enabled) record.state = { paused: {} };
    await this.save(doc);
    return { result: scheduleResult(record), stop };
  }

  async update(input: Schedule) {
    const doc = await this.read();
    const oldKey = Object.keys(doc.records).find(key => key.toUpperCase() === input.id.toUpperCase());
    const old = oldKey ? doc.records[oldKey] as ScheduleRecord : undefined;
    if (input.id && !old) throw new Error("That schedule no longer exists.");
    if (old && (unsupported(old) || "running" in old.state || this.completedRuns.has(old.id))) throw new Error("This schedule cannot be edited while running or with settings that require Ox on Apple devices.");
    const record = this.record(input, old);
    if (input.model && JSON.stringify(input.model) !== JSON.stringify(this.models[record.id])) {
      await this.saveModels({ ...this.models, [record.id]: input.model });
    }
    doc.records[oldKey ?? record.id] = record;
    await this.save(doc);
    return this.list();
  }

  async remove(id: string) {
    const doc = await this.read();
    const key = Object.keys(doc.records).find(key => key.toUpperCase() === id.toUpperCase());
    if (!key) throw new Error("That schedule no longer exists.");
    const record = doc.records[key] as ScheduleRecord;
    if (this.completedRuns.has(record.id)) throw new Error("Wait for the active schedule to finish.");
    const stop = "running" in record.state && record.lastChatID ? this.conversationKey(record.lastChatID) : undefined;
    delete doc.records[key];
    await this.save(doc);
    if (this.models[key.toUpperCase()]) {
      const models = { ...this.models };
      delete models[key.toUpperCase()];
      await this.saveModels(models);
    }
    return stop;
  }

  async due() {
    if (this.migrationFailure) return [];
    const records = this.records(await this.read());
    if (this.completedRuns.size || records.some(record => "running" in record.state)) return [];
    return records.filter(record => "active" in record.state && !unsupported(record) &&
      (timestamp(record.deadline) ?? Infinity) > Date.now() &&
      (timestamp(record.nextFireAt) ?? Infinity) <= Date.now()).sort((a, b) => Date.parse(a.nextFireAt!) - Date.parse(b.nextFireAt!));
  }

  async expire() {
    if (this.migrationFailure) return [];
    const doc = await this.read();
    const due = this.records(doc).filter(record => ("active" in record.state || "running" in record.state) &&
      (timestamp(record.deadline) ?? Infinity) <= Date.now());
    const running = due.flatMap(record => "running" in record.state && record.lastChatID ? [record.lastChatID] : []);
    for (const record of due) { record.state = { expired: {} }; delete record.nextFireAt; }
    if (due.length) await this.save(doc);
    return running.map(id => this.conversationKey(id));
  }

  async claim(id: string, manual: boolean) {
    const doc = await this.read();
    const records = this.records(doc);
    const record = records.find(item => item.id.toUpperCase() === id.toUpperCase());
    if (!record || (!manual && !("active" in record.state))) throw new Error("That schedule is unavailable.");
    if (unsupported(record)) throw new Error("Run this schedule from Ox on Apple devices to use its full settings.");
    if ((timestamp(record.deadline) ?? Infinity) <= Date.now()) throw new Error("This schedule’s deadline has passed.");
    if (this.completedRuns.size || records.some(item => "running" in item.state)) throw new Error("Wait for the active schedule to finish before starting another.");
    const token = newID();
    record.nextFireAt ??= isoDate(Date.now());
    record.state = { running: { _0: token } };
    delete record.lastChatID;
    await this.save(doc);
    return { record, token, model: this.models[record.id.toUpperCase()] };
  }

  private conversationIdentity(conversation: string) {
    const id = Number(conversation);
    if (!Number.isSafeInteger(id) || id < 0 || String(id) !== conversation) throw new Error("The schedule’s conversation is unavailable.");
    return compatibilityConversationID(this.profileID, id);
  }

  conversationKey(identity: string) {
    const id = parseCompatibilityConversationID(this.profileID, identity);
    if (id === undefined) throw new Error("The schedule’s linked conversation is unavailable.");
    return String(id);
  }

  async bind(id: string, token: string, conversation: string) {
    const doc = await this.read();
    const record = this.records(doc).find(item => item.id === id);
    if (!record || !("running" in record.state) || record.state.running._0 !== token) throw new Error("The schedule is no longer running.");
    record.lastChatID = this.conversationIdentity(conversation);
    await this.save(doc);
  }

  async complete(conversation: string) {
    const doc = await this.read();
    const identity = this.conversationIdentity(conversation);
    const record = this.records(doc).find(item => item.lastChatID === identity && "running" in item.state);
    if (!record || !("running" in record.state) || !record.condition || (timestamp(record.deadline) ?? Infinity) <= Date.now()) {
      throw new Error("Only the active run of a conditional schedule can complete it.");
    }
    const token = record.state.running._0;
    record.state = { completed: {} };
    delete record.nextFireAt;
    await this.save(doc);
    this.completedRuns.set(record.id, token);
    return { id: record.id, completed: true };
  }

  async settle(id: string, token: string, outcome: NonNullable<ScheduleRecord["lastOutcome"]>) {
    const doc = await this.read();
    const record = this.records(doc).find(item => item.id === id);
    const completed = this.completedRuns.get(id) === token;
    if (completed) this.completedRuns.delete(id);
    if (!record || (!completed && (!("running" in record.state) || record.state.running._0 !== token))) return;
    const now = Date.now();
    record.lastRunAt = isoDate(now);
    record.lastOutcome = outcome;
    if (!completed) {
      const next = record.recurrence.type === "once" ? undefined : nextOccurrence(record.recurrence, now);
      if (next !== undefined) record.nextFireAt = isoDate(next); else delete record.nextFireAt;
      record.state = "succeeded" in outcome ? record.nextFireAt ? { active: {} } : { completed: {} } : { paused: {} };
    }
    if ((timestamp(record.deadline) ?? Infinity) <= now && !("completed" in record.state)) {
      record.state = { expired: {} };
      delete record.nextFireAt;
    }
    await this.save(doc);
  }
}
