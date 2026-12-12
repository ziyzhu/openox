import { connectProfile, requireEndpoint } from "./profile-request.ts";
import { fail, type CliContext } from "./lib.ts";

type LogError = { type: string; domain: string; code: number; message: string; detail?: string; underlying?: LogError[] };

type LogRow = {
  seq: number;
  time: string;
  level: string;
  category: string;
  thread?: string;
  location: string;
  message: string;
  launch?: string;
  conversation?: string;
  submission?: string;
  turn?: string;
  request?: string;
  error?: LogError;
};

type Options = ReturnType<typeof parseOptions>;

const LEVELS = ["debug", "info", "warning", "error"];

export async function logs(args: string[], context: CliContext): Promise<void> {
  const options = parseOptions(args);
  if (context.conversation) options.conversation = context.conversation;
  if (!options.follow) {
    const pages: LogRow[][] = [];
    const cursors = new Set<string>(options.cursor ? [options.cursor] : []);
    let cursor = options.cursor;
    let nextCursor: string | undefined;
    let hasMore = false;
    let count = 0;
    do {
      const result = await requireEndpoint("logs.list", context, options.timeoutMs, logParams(options, cursor));
      if ((options.page || options.all || options.tail > options.limit && Number.isFinite(options.tail))
          && typeof result.hasMore !== "boolean") fail("Ox does not support log pagination; update Ox on the device");
      nextCursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      hasMore = result.hasMore === true;
      if (hasMore && (!nextCursor || cursors.has(nextCursor))) fail("Ox returned an invalid log pagination cursor");
      const rows = windowed(correlated(typeof result.hasMore === "boolean" ? result.logs as LogRow[]
        : filteredRows(result.logs, options.level, options.grep, options.category, options.since), options), options);
      pages.push(rows);
      count += rows.length;
      cursor = nextCursor;
      if (cursor) cursors.add(cursor);
    } while (!options.page && hasMore && (options.all || count < options.tail && Number.isFinite(options.tail)));
    const rows = limitedRows(pages.reverse().flat(), options.tail);
    if (options.triage) printTriage(rows, options);
    else if (options.summary) printSummary(rows, options.json);
    else if (options.page && options.json) console.log(JSON.stringify({ logs: rows, nextCursor: nextCursor ?? null, hasMore }, null, 2));
    else {
      printRows(rows, options.json, false);
      if (options.page && nextCursor) process.stderr.write(`Next cursor: ${nextCursor}\n`);
    }
    return;
  }
  await followLogs(context, options);
}

function logParams(options: Options, cursor?: string): Record<string, unknown> {
  const since = options.around ? new Date(Date.parse(options.around) - options.windowMs).toISOString() : options.since;
  return {
    ...(options.limit !== 2000 ? { limit: options.limit } : {}),
    ...(cursor ? { cursor } : {}),
    ...(options.level ? { level: options.level } : {}),
    ...(options.grep ? { query: options.grep } : {}),
    ...(options.category ? { category: options.category } : {}),
    ...(since ? { since } : {}),
    ...(options.launch ? { launch: options.launch } : {}),
    ...(options.conversation ? { conversation: options.conversation } : {}),
    ...(options.request ? { request: options.request } : {}),
  };
}

function correlated(rows: LogRow[], options: Options): LogRow[] {
  const same = (expected: string, actual: string | undefined, row: LogRow) =>
    !expected || actual?.toLowerCase() === expected.toLowerCase() || row.message.toLowerCase().includes(expected.toLowerCase());
  return rows.filter(row => same(options.launch, row.launch, row) && same(options.conversation, row.conversation, row)
    && same(options.request, row.request, row));
}

function windowed(rows: LogRow[], options: Options): LogRow[] {
  if (!options.around) return rows;
  const center = Date.parse(options.around);
  return rows.filter(row => Math.abs(Date.parse(row.time) - center) <= options.windowMs);
}

async function followLogs(
  context: CliContext,
  options: Options,
): Promise<void> {
  let previous: Map<string, number> | undefined;
  let stopping = false;
  const profile = connectProfile(context);
  const stop = () => {
    stopping = true;
    profile.close();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    while (!stopping) {
      try {
        const result = await profile.request("logs.list", options.timeoutMs, logParams(options));
        if (stopping) break;
        const allRows = Array.isArray(result.logs) ? result.logs as LogRow[] : [];
        const current = new Map<string, number>();
        const unseen = allRows.filter(row => {
          const key = JSON.stringify([row.time, row.level, row.category, row.thread, row.location, row.message]);
          const count = (current.get(key) ?? 0) + 1;
          current.set(key, count);
          return count > (previous?.get(key) ?? 0);
        });
        const filtered = correlated(typeof result.hasMore === "boolean" ? unseen
          : filteredRows(unseen, options.level, options.grep, options.category, options.since), options);
        const rows = previous ? filtered : limitedRows(filtered, options.tail);
        previous = current;
        printRows(rows, options.json, true);
      } catch (error) {
        if (!stopping) process.stderr.write(`logs: ${(error as Error).message}; retrying\n`);
      }
      if (!stopping) await Bun.sleep(options.intervalMs);
    }
  } finally {
    profile.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

function parseOptions(args: string[]): {
  timeoutMs: number;
  intervalMs: number;
  json: boolean;
  follow: boolean;
  level: string;
  grep: string;
  tail: number;
  limit: number;
  cursor?: string;
  page: boolean;
  all: boolean;
  summary: boolean;
  category: string;
  since: string;
  launch: string;
  conversation: string;
  request: string;
  around: string;
  windowMs: number;
  triage: boolean;
} {
  let timeoutMs = 30000;
  let intervalMs = 1000;
  let json = false;
  let follow = false;
  let level = "";
  let grep = "";
  let tail = Number.POSITIVE_INFINITY;
  let limit = 2000;
  let cursor: string | undefined;
  let page = false;
  let all = false;
  let summary = false;
  let category = "";
  let since = "";
  let launch = "";
  let request = "";
  let around = "";
  let windowMs: number | undefined;
  let triage = false;
  const value = (argument: string, flag: string, index: number): [string, number] => argument === flag
    ? [requiredValue(args[index + 1], flag), index + 1]
    : [requiredValue(argument.slice(flag.length + 1), flag), index];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--json") json = true;
    else if (argument === "--follow" || argument === "-f") follow = true;
    else if (argument === "--page") page = true;
    else if (argument === "--all") all = true;
    else if (argument === "--summary") summary = true;
    else if (argument === "--triage") triage = true;
    else if (argument === "--launch" || argument.startsWith("--launch=")) [launch, index] = value(argument, "--launch", index);
    else if (argument === "--request" || argument.startsWith("--request=")) [request, index] = value(argument, "--request", index);
    else if (argument === "--around" || argument.startsWith("--around=")) [around, index] = value(argument, "--around", index);
    else if (argument === "--window" || argument.startsWith("--window=")) {
      let seconds: string;
      [seconds, index] = value(argument, "--window", index);
      windowMs = positiveNumber(seconds, "--window") * 1000;
    }
    else if (argument === "--limit") limit = pageLimit(args[++index]);
    else if (argument.startsWith("--limit=")) limit = pageLimit(argument.slice(8));
    else if (argument === "--cursor") cursor = requiredValue(args[++index], "--cursor");
    else if (argument.startsWith("--cursor=")) cursor = requiredValue(argument.slice(9), "--cursor");
    else if (argument === "--category") category = requiredValue(args[++index], "--category");
    else if (argument.startsWith("--category=")) category = requiredValue(argument.slice(11), "--category");
    else if (argument === "--since") since = requiredValue(args[++index], "--since");
    else if (argument.startsWith("--since=")) since = requiredValue(argument.slice(8), "--since");
    else if (argument === "--level") level = requiredValue(args[++index], "--level").toLowerCase();
    else if (argument.startsWith("--level=")) level = argument.slice(8).toLowerCase();
    else if (argument === "--grep") grep = requiredValue(args[++index], "--grep");
    else if (argument.startsWith("--grep=")) grep = argument.slice(7);
    else if (argument === "--tail") tail = nonnegativeInteger(args[++index], "--tail");
    else if (argument.startsWith("--tail=")) tail = nonnegativeInteger(argument.slice(7), "--tail");
    else if (argument === "--timeout") timeoutMs = positiveNumber(args[++index], "--timeout");
    else if (argument.startsWith("--timeout=")) timeoutMs = positiveNumber(argument.slice(10), "--timeout");
    else if (argument === "--interval") intervalMs = positiveNumber(args[++index], "--interval");
    else if (argument.startsWith("--interval=")) intervalMs = positiveNumber(argument.slice(11), "--interval");
    else if (argument === "-h" || argument === "--help") {
      console.log([
        `Usage: ox [--profile <ws-url>] profile logs [--level ${LEVELS.join("|")}] [--grep <substring>] [--category <name>] [--since <ISO-8601>]`,
        "         [--launch <id>] [--request <id>] [--around <ISO-8601> [--window <seconds>]] [--tail <count>] [--limit 1..2000]",
        "         [--page | --cursor <token> | --all | --follow] [--summary | --triage] [--json] [--timeout 30000] [--interval 1000]",
        "",
        "  --triage   Rank warning/error groups in the latest launch (or --launch/--since scope) with their error chains and preceding context.",
        "  --launch   Rows from one app launch; ids appear in launch headers and App.launch rows.",
        "  --request  Rows caused by one Profile RPC request (the JSON-RPC id).",
        "  --around   Rows within --window seconds (default 30) of a timestamp.",
      ].join("\n"));
      process.exit(0);
    } else fail(`unknown option: ${argument}`);
  }
  if (level && !LEVELS.includes(level)) fail(`--level must be one of ${LEVELS.join(", ")}`);
  if (cursor) page = true;
  if (page && (all || follow || Number.isFinite(tail))) fail("--page/--cursor cannot be combined with --all, --follow, or --tail");
  if (all && (follow || Number.isFinite(tail))) fail("--all cannot be combined with --follow or --tail");
  if (summary && triage) fail("--summary cannot be combined with --triage");
  if ((summary || triage) && (page || follow)) fail("--summary/--triage cannot be combined with --page, --cursor, or --follow");
  if (around && Number.isNaN(Date.parse(around))) fail("--around requires an ISO-8601 timestamp");
  if (around && (since || follow || page)) fail("--around cannot be combined with --since, --follow, or --page");
  if (windowMs !== undefined && !around) fail("--window requires --around");
  if ((summary || triage || around) && !Number.isFinite(tail)) all = true;
  if (follow && !Number.isFinite(tail)) tail = 20;
  return {
    timeoutMs, intervalMs, json, follow, level, grep, tail, limit, cursor, page, all, summary, category, since,
    launch, conversation: "", request, around, windowMs: windowMs ?? 30_000, triage,
  };
}

function filteredRows(value: unknown, level: string, grep: string, category: string, since: string): LogRow[] {
  let rows = Array.isArray(value) ? value as LogRow[] : [];
  const minimum = LEVELS.indexOf(level);
  if (minimum >= 0) rows = rows.filter(row => LEVELS.indexOf(row.level) >= minimum);
  if (category) rows = rows.filter(row => row.category === category);
  if (since) rows = rows.filter(row => Date.parse(row.time) >= Date.parse(since));
  if (grep) {
    const needle = grep.toLowerCase();
    rows = rows.filter(row => [row.message, row.category, row.launch, row.conversation, row.submission, row.turn, row.request, row.error && errorSummary(row.error)]
      .some(value => value?.toLowerCase().includes(needle)));
  }
  return rows;
}

function limitedRows(rows: LogRow[], count: number): LogRow[] {
  if (count === 0) return [];
  return Number.isFinite(count) ? rows.slice(-count) : rows;
}

function printRows(rows: LogRow[], json: boolean, streaming: boolean): void {
  if (json) {
    if (streaming) rows.forEach(row => console.log(JSON.stringify(row)));
    else console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length && !streaming) {
    console.log("(no logs)");
    return;
  }
  let launch = printRows.lastLaunch;
  for (const row of rows) {
    if (row.launch && row.launch !== launch) {
      console.log(`── launch ${row.launch} ──`);
      launch = row.launch;
    }
    console.log(formatRow(row));
    if (row.error) console.log(`    ↳ ${errorSummary(row.error)}`);
  }
  if (streaming) printRows.lastLaunch = launch;
}
printRows.lastLaunch = undefined as string | undefined;

function shortID(value: string): string {
  return value.length > 12 ? value.slice(0, 8) : value;
}

function formatRow(row: LogRow): string {
  const time = row.time.padEnd(24);
  const level = row.level.toUpperCase().padEnd(7);
  const thread = row.thread ? `(${row.thread}) ` : "";
  const tags = [["conv", row.conversation], ["turn", row.turn], ["req", row.request]]
    .flatMap(([key, value]) => value ? [`${key}=${shortID(value)}`] : []);
  return `${time} ${level} ${row.category} ${thread}${row.location} ${row.message}${tags.length ? `  [${tags.join(" ")}]` : ""}`;
}

function errorSummary(error: LogError): string {
  const head = `${error.type} ${error.domain}#${error.code} "${error.message}"`;
  return [head, ...(error.underlying ?? []).map(errorSummary)].join(" <- ");
}

function eventName(row: LogRow): string {
  return row.message.replace(/^((conversation|submission|turn|request)=\S+ )+/, "").split(" ", 1)[0]!;
}

function printTriage(all: LogRow[], options: Options): void {
  const launches = [...new Set(all.flatMap(row => row.launch ? [row.launch] : []))];
  const scoped = options.launch || options.since || options.around || !launches.length ? undefined : launches.at(-1);
  const rows = scoped ? all.filter(row => row.launch === scoped) : all;
  const launchRow = rows.find(row => eventName(row) === "App.launch");
  const failures = rows.flatMap((row, index) => row.level === "warning" || row.level === "error" ? [{ row, index }] : []);
  const groups = new Map<string, { level: string; category: string; event: string; error?: string; count: number; first: string; last: string; index: number }>();
  for (const { row, index } of failures) {
    const error = row.error ? `${row.error.domain}#${row.error.code}` : undefined;
    const key = [row.level, row.category, eventName(row), error].join("\u0000");
    const group = groups.get(key);
    if (group) Object.assign(group, { count: group.count + 1, last: row.time, index });
    else groups.set(key, { level: row.level, category: row.category, event: eventName(row), error, count: 1, first: row.time, last: row.time, index });
  }
  const ranked = [...groups.values()]
    .sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level) || a.first.localeCompare(b.first))
    .slice(0, 15)
    .map(group => {
      const row = rows[group.index]!;
      const related = (other: LogRow) => (row.request && other.request === row.request) || (row.turn && other.turn === row.turn)
        || (row.conversation && other.conversation === row.conversation);
      const before = rows.slice(0, group.index);
      const linked = row.request || row.turn || row.conversation ? before.filter(related) : [];
      const context = (linked.length ? linked : before).slice(-4);
      return { ...group, latest: row, context };
    });
  const result = {
    scope: scoped ? { launch: scoped } : { launch: null, rows: "all fetched" },
    launch: launchRow?.message ?? null,
    launches: launches.length,
    rows: rows.length,
    first: rows[0]?.time ?? null,
    last: rows.at(-1)?.time ?? null,
    levels: Object.fromEntries(LEVELS.map(level => [level, rows.filter(row => row.level === level).length])),
    groups: ranked,
  };
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`scope ${scoped ? `launch ${scoped}` : "all fetched rows"} · ${result.rows} rows ${result.first ?? "-"} .. ${result.last ?? "-"} · launches seen ${result.launches}`);
  if (launchRow) console.log(launchRow.message);
  console.log(LEVELS.toReversed().map(level => `${level}=${result.levels[level]}`).join(" "));
  if (!ranked.length) {
    console.log("(no warnings or errors)");
    return;
  }
  ranked.forEach((group, rank) => {
    console.log("");
    console.log(`#${rank + 1} ${group.level.toUpperCase()} ${group.category} ${group.event}${group.error ? ` ${group.error}` : ""} ×${group.count}  first=${group.first} last=${group.last}`);
    for (const row of group.context) console.log(`    ${formatRow(row)}`);
    console.log(`  → ${formatRow(group.latest)}`);
    if (group.latest.error) console.log(`    ↳ ${errorSummary(group.latest.error)}`);
  });
}

function printSummary(rows: LogRow[], json: boolean): void {
  const groups = new Map<string, { event: string; level: string; category: string; count: number; first: string; last: string }>();
  for (const row of rows) {
    const event = eventName(row);
    const key = `${row.level}\u0000${row.category}\u0000${event}`;
    const group = groups.get(key);
    if (group) {
      group.count++;
      group.last = row.time;
    } else groups.set(key, { event, level: row.level, category: row.category, count: 1, first: row.time, last: row.time });
  }
  const events = [...groups.values()].sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level) || b.count - a.count);
  const levels = Object.fromEntries(LEVELS.map(level => [level, rows.filter(row => row.level === level).length]));
  const summary = { rows: rows.length, first: rows[0]?.time ?? null, last: rows.at(-1)?.time ?? null, levels, events };
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`${summary.rows} rows ${summary.first ?? "-"} .. ${summary.last ?? "-"}`);
  console.log(LEVELS.toReversed().map(level => `${level}=${levels[level]}`).join(" "));
  for (const group of events) {
    console.log(`${String(group.count).padStart(6)} ${group.level.toUpperCase().padEnd(7)} ${group.category} ${group.event} last=${group.last}`);
  }
}

function requiredValue(value: string | undefined, flag: string): string {
  return value || fail(`${flag} requires a value`);
}

function positiveNumber(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) fail(`${flag} requires a positive number`);
  return parsed;
}

function pageLimit(value: string | undefined): number {
  const parsed = nonnegativeInteger(value, "--limit");
  if (parsed < 1 || parsed > 2000) fail("--limit must be an integer from 1 to 2000");
  return parsed;
}

function nonnegativeInteger(value: string | undefined, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) fail(`${flag} requires a nonnegative integer`);
  return parsed;
}
