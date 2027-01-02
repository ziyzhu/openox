import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { LogPrivacy } from "./LogPrivacy";
import type { LogQuery } from "./LogQuery";

export type LogLevel = "debug" | "info" | "warning" | "error";

export type LogCorrelation = { conversation?: string; turn?: string; request?: string };
export type LogLine = { ts: string; level: LogLevel; category: string; thread: string; loc: string; msg: string; launch?: string } & LogCorrelation;

type LogCursor = { version: 1; file: string; before: number; anchor: string; filters: string };
export type LogPage = { entries: (LogLine & { seq: number })[]; nextCursor?: string };

const launch = randomUUID();
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("base64");
const invalidCursor = "Invalid log cursor or changed filters. Start a new log read.";
const expiredCursor = "Log cursor expired after compaction or file replacement. Start a new log read.";

function parseLine(text: string): LogLine | undefined {
  try { return text ? JSON.parse(text) as LogLine : undefined; } catch { return undefined; }
}

function lineAt(data: Buffer, offset: number) {
  const end = data.indexOf(0x0a, offset);
  return data.subarray(offset, end < 0 ? undefined : end);
}

function decodeCursor(cursor: string, filters: string): LogCursor {
  let token: LogCursor;
  try { token = JSON.parse(Buffer.from(cursor, "base64").toString("utf8")) as LogCursor; } catch { throw new Error(invalidCursor); }
  if (token?.version !== 1 || token.filters !== filters || !Number.isSafeInteger(token.before)) throw new Error(invalidCursor);
  return token;
}

export class LogFile {
  static readonly shared = new LogFile();
  private static readonly maxBytes = 10 * 1024 * 1024;
  private static readonly compactBytes = 5 * 1024 * 1024;
  private static readonly maxMessage = 8192;
  private static readonly flushThreshold = 64;
  private static readonly flushDelay = 2000;
  private fileURL?: string;
  private pending: string[] = [];
  private scheduled?: ReturnType<typeof setTimeout>;

  static url(profileRoot: string) { return join(profileRoot, ".ox", "logs.jsonl"); }

  append(date: Date, level: LogLevel, category: string, thread: string, loc: string, msg: string, correlation: LogCorrelation = {}) {
    const line: LogLine = { ts: date.toISOString(), level, category, thread, loc, msg: LogPrivacy.text(msg, LogFile.maxMessage), launch, ...correlation };
    this.pending.push(JSON.stringify(line));
    if (!this.fileURL && this.pending.length > LogFile.flushThreshold) this.pending.shift();
    if (this.pending.length >= LogFile.flushThreshold) this.flush();
    else if (!this.scheduled) {
      this.scheduled = setTimeout(() => { this.scheduled = undefined; this.flush(); }, LogFile.flushDelay);
      this.scheduled.unref?.();
    }
  }

  activate(profileRoot: string) {
    const destination = LogFile.url(profileRoot);
    if (this.fileURL === destination) return;
    this.flush();
    this.fileURL = destination;
    this.flush();
  }

  suspend(profileRoot: string) {
    if (this.fileURL !== LogFile.url(profileRoot)) return;
    this.flush();
    this.fileURL = undefined;
  }

  synchronize() { this.flush(); }

  read(profileRoot: string): LogLine[] {
    return this.data(LogFile.url(profileRoot)).toString("utf8").split("\n").flatMap(text => parseLine(text) ?? []);
  }

  page(profileRoot: string, query: LogQuery, limit: number, cursor?: string): LogPage {
    const path = LogFile.url(profileRoot);
    const data = this.data(path);
    if (!data.length) {
      if (cursor) throw new Error(expiredCursor);
      return { entries: [] };
    }
    const file = digest(path) + ":" + statSync(path).ino;
    const filters = digest(query.identity);
    const token = cursor ? decodeCursor(cursor, filters) : undefined;
    if (token && (token.file !== file || token.before < 0 || token.before >= data.length || token.before > 0 && data[token.before - 1] !== 0x0a ||
      token.anchor !== digest(lineAt(data, token.before)))) throw new Error(expiredCursor);
    const entries: LogPage["entries"] = [];
    let end = token?.before ?? data.length;
    while (end > 0) {
      const start = end < 2 ? 0 : data.lastIndexOf(0x0a, end - 2) + 1;
      const line = parseLine(data.toString("utf8", start, end).trimEnd());
      end = start;
      if (!line || !query.matches(line)) continue;
      if (entries.length === limit) {
        const before = entries.at(-1)!.seq - 1;
        const next: LogCursor = { version: 1, file, before, anchor: digest(lineAt(data, before)), filters };
        return { entries: entries.reverse(), nextCursor: Buffer.from(JSON.stringify(next)).toString("base64") };
      }
      entries.push({ ...line, seq: start + 1 });
    }
    return { entries: entries.reverse() };
  }

  private data(path: string) {
    this.flush();
    try { return readFileSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
      throw error;
    }
  }

  private flush() {
    if (!this.fileURL || !this.pending.length) return;
    const lines = this.pending.splice(0);
    try {
      mkdirSync(dirname(this.fileURL), { recursive: true });
      appendFileSync(this.fileURL, lines.join("\n") + "\n");
      if (statSync(this.fileURL).size > LogFile.maxBytes) this.compact(this.fileURL);
    } catch (error) {
      process.stderr.write(`LogFile.flush failed lines=${lines.length} error=${String(error)}\n`);
    }
  }

  private compact(path: string) {
    const data = readFileSync(path);
    const start = data.indexOf(0x0a, data.length - LogFile.compactBytes);
    writeFileSync(path, start < 0 ? Buffer.alloc(0) : data.subarray(start + 1));
  }
}
