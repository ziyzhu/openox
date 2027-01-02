import type { LogLevel, LogLine } from "./LogFile";

const order: Record<LogLevel, number> = { debug: 0, info: 1, warning: 2, error: 3 };
const contains = (text: string | undefined, needle: string) => !!text?.toLocaleLowerCase().includes(needle.toLocaleLowerCase());

export type LogFilters = { level?: unknown; category?: unknown; query?: unknown; since?: unknown; launch?: unknown; request?: unknown; conversation?: string };

function optional(value: unknown) { return typeof value === "string" ? value : undefined; }

export class LogQuery {
  readonly level: LogLevel;
  readonly category?: string;
  readonly query?: string;
  readonly since?: number;
  readonly correlation: { launch?: string; conversation?: string; request?: string };

  constructor(filters: LogFilters) {
    const level = optional(filters.level) ?? "debug";
    if (!Object.hasOwn(order, level)) throw new Error("Invalid log level");
    this.level = level as LogLevel;
    this.category = optional(filters.category);
    this.query = optional(filters.query);
    const since = optional(filters.since);
    if (since !== undefined) {
      const date = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(since) ? Date.parse(since) : NaN;
      if (Number.isNaN(date)) throw new Error("Log since filter must be an ISO 8601 timestamp with a time zone");
      this.since = date;
    }
    this.correlation = { launch: optional(filters.launch), conversation: filters.conversation, request: optional(filters.request) };
  }

  get identity() { return JSON.stringify([this.level, this.category, this.query, this.since, this.correlation.launch, this.correlation.conversation, this.correlation.request]); }

  matches(line: LogLine) {
    const { launch, conversation, request } = this.correlation;
    return order[line.level] >= order[this.level]
      && (this.category === undefined || this.category === line.category)
      && (this.since === undefined || Date.parse(line.ts) >= this.since)
      && (launch === undefined || line.launch?.toLowerCase() === launch.toLowerCase() || contains(line.msg, launch))
      && (request === undefined || line.request?.toLowerCase() === request.toLowerCase() || contains(line.msg, request))
      && (conversation === undefined || line.conversation === conversation || ` ${line.msg} `.includes(` conversation=${conversation} `))
      && (this.query === undefined || [line.msg, line.category, line.launch, line.conversation, line.turn, line.request].some(text => contains(text, this.query!)));
  }
}
