export type BackgroundSchedule = { kind: "once"; at: number } | { kind: "cron"; expression: string; until: number };

export const backgroundScheduleLimits = {
  maxDelayMs: 7 * 24 * 60 * 60 * 1000,
  seriesMs: 30 * 24 * 60 * 60 * 1000,
  pastToleranceMs: 60_000,
  maxLength: 100,
};

const DURATION = /^(\d{1,9})(s|m|h|d)$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;
const FORMS = "Use a duration (\"0s\", \"10m\", \"2h\", \"1d\"), an ISO time with offset (\"2026-12-15T09:00-08:00\"), or a 5-field cron (\"*/15 * * * *\").";

export class ScheduleError extends Error {}

export function parseSchedule(text: unknown, now: number): BackgroundSchedule {
  if (typeof text !== "string" || !text.trim() || text.length > backgroundScheduleLimits.maxLength) throw new ScheduleError(`schedule is invalid. ${FORMS}`);
  const value = text.trim();
  const duration = DURATION.exec(value);
  if (duration) {
    const delay = Number(duration[1]) * UNIT_MS[duration[2] as keyof typeof UNIT_MS];
    if (delay > backgroundScheduleLimits.maxDelayMs) throw new ScheduleError("schedule must be at most 7 days away");
    return { kind: "once", at: now + delay };
  }
  if (ISO.test(value)) {
    const at = Date.parse(value);
    if (!Number.isFinite(at)) throw new ScheduleError(`schedule ${JSON.stringify(value)} is not a valid time`);
    if (at < now - backgroundScheduleLimits.pastToleranceMs) throw new ScheduleError(`schedule ${JSON.stringify(value)} is in the past`);
    if (at > now + backgroundScheduleLimits.maxDelayMs) throw new ScheduleError("schedule must be at most 7 days away");
    return { kind: "once", at: Math.max(at, now) };
  }
  if (value.split(/\s+/).length === 5) {
    const cron = parseCron(value);
    const until = now + backgroundScheduleLimits.seriesMs;
    if (nextCronTime(cron, now) === undefined) throw new ScheduleError(`cron ${JSON.stringify(value)} never runs in the next 30 days`);
    return { kind: "cron", expression: value.split(/\s+/).join(" "), until };
  }
  throw new ScheduleError(`schedule ${JSON.stringify(value)} is not recognized. ${FORMS}`);
}

export type Cron = { minutes: Set<number>; hours: Set<number>; days: Set<number>; months: Set<number>; weekdays: Set<number>; anyDay: boolean; anyWeekday: boolean };

export function parseCron(expression: string): Cron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new ScheduleError(`cron must have 5 fields. ${FORMS}`);
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]!));
  if (weekdays!.delete(7)) weekdays!.add(0);
  return { minutes: minutes!, hours: hours!, days: days!, months: months!, weekdays: weekdays!, anyDay: parts[2] === "*", anyWeekday: parts[4] === "*" };
}

function parseField(text: string, field: (typeof FIELDS)[number]) {
  const values = new Set<number>();
  const invalid = () => new ScheduleError(`cron ${field.name} field ${JSON.stringify(text)} is invalid`);
  for (const item of text.split(",")) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(item);
    if (!match) throw invalid();
    const step = match[2] === undefined ? 1 : Number(match[2]);
    const [low, high] = match[1] === "*" ? [field.min, field.max]
      : match[1]!.includes("-") ? match[1]!.split("-").map(Number) as [number, number]
      : [Number(match[1]), match[2] === undefined ? Number(match[1]) : field.max];
    if (step < 1 || low < field.min || high > field.max || low > high) throw invalid();
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return values;
}

export function nextCronTime(cron: Cron, after: number, until = after + backgroundScheduleLimits.seriesMs): number | undefined {
  const date = new Date(after);
  date.setSeconds(0, 0);
  date.setMinutes(date.getMinutes() + 1);
  for (let guard = 0; guard < 100_000 && date.getTime() <= until; guard++) {
    if (!cron.months.has(date.getMonth() + 1)) { date.setMonth(date.getMonth() + 1, 1); date.setHours(0, 0, 0, 0); continue; }
    if (!dayMatches(cron, date)) { date.setDate(date.getDate() + 1); date.setHours(0, 0, 0, 0); continue; }
    if (!cron.hours.has(date.getHours())) { date.setHours(date.getHours() + 1, 0, 0, 0); continue; }
    if (!cron.minutes.has(date.getMinutes())) { date.setMinutes(date.getMinutes() + 1, 0, 0); continue; }
    return date.getTime();
  }
  return undefined;
}

function dayMatches(cron: Cron, date: Date) {
  const day = cron.days.has(date.getDate());
  const weekday = cron.weekdays.has(date.getDay());
  if (cron.anyDay) return weekday;
  if (cron.anyWeekday) return day;
  return day || weekday;
}

export function nextRun(schedule: BackgroundSchedule, after: number) {
  return schedule.kind === "once" ? undefined : nextCronTime(parseCron(schedule.expression), after, schedule.until);
}
