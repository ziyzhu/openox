import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { Log } from "../../Diagnostics/Logging";

type Binding = null | string | number | { integer: string } | { blob: number[] };
type Cell = null | string | number | { integer: string } | { blob: number[] };

const resultByteLimit = 64 * 1024 * 1024;
const safeInteger = 9_007_199_254_740_991n;

export class DurableDatabase {
  private connection?: DatabaseSync;
  private closed = false;

  constructor(private readonly url: string) {}

  perform(op: string, sql: string, params: Binding[]): unknown {
    if (op === "close") {
      if (this.connection) {
        if (this.connection.isTransaction) this.connection.exec("ROLLBACK");
        this.erase();
        this.connection.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        this.connection.close();
        this.connection = undefined;
      }
      this.closed = true;
      return null;
    }
    if (this.closed) throw new Error("Database closed");
    const connection = this.connection ?? this.open();
    if (op === "exec") {
      connection.exec(sql);
      return null;
    }
    if (!["run", "runCounted", "get", "all"].includes(op)) throw new Error("Unknown SQL operation");
    const statement = connection.prepare(sql);
    statement.setReadBigInts(true);
    const bindings = params.map(value => this.bind(value));
    const started = performance.now();
    if (op === "run" || op === "runCounted") {
      const result = statement.run(...bindings);
      return op === "runCounted" ? Number(result.changes) : null;
    }
    const rows: Record<string, Cell>[] = [];
    let bytes = 0;
    for (const raw of statement.iterate(...bindings) as Iterable<Record<string, SQLOutputValue>>) {
      const row: Record<string, Cell> = {};
      for (const [column, value] of Object.entries(raw)) {
        const cell = this.value(value);
        if (typeof cell === "string") bytes += Buffer.byteLength(cell);
        row[column] = cell;
      }
      if (bytes > resultByteLimit) throw new Error("SQL result exceeds the size limit");
      rows.push(row);
      if (op === "get") break;
    }
    const elapsed = Math.round(performance.now() - started);
    if (bytes >= 1_048_576) Log.agent.warning(`DurableDatabase.largeResult op=${op} rows=${rows.length} bytes=${bytes} ms=${elapsed} sql=${sql.slice(0, 80)}`);
    return op === "get" ? rows[0] ?? null : rows;
  }

  private open() {
    mkdirSync(dirname(this.url), { recursive: true });
    const connection = new DatabaseSync(this.url);
    try {
      const mode = basename(dirname(this.url)) === ".ox" ? "DELETE" : "WAL";
      connection.exec(`PRAGMA journal_mode=${mode}; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`);
      if (this.persistent) connection.exec("PRAGMA secure_delete=ON");
    } catch (error) {
      connection.close();
      throw error;
    }
    this.connection = connection;
    if (this.erase() > 0) {
      try { connection.exec("VACUUM"); } catch (error) { Log.agent.warning(`DurableDatabase.vacuum failed error=${String(error)}`); }
    }
    return connection;
  }

  private get persistent() { return basename(this.url) === "state.sqlite"; }

  erase() {
    const connection = this.connection;
    if (!connection || !this.persistent || connection.isTransaction) return 0;
    try {
      if (!connection.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'document_revisions'").get()) return 0;
      const deleted = this.deletedConversations(connection);
      if (!deleted.size) return 0;
      const rows = connection.prepare("SELECT id, owner_conversation_id AS owner, record FROM conversations").all() as { id: number; owner: number | null; record: string }[];
      const records = new Map(rows.map(row => [Number(row.id), { owner: row.owner === null ? undefined : Number(row.owner), parent: this.parent(row.record) }]));
      const gone = new Set([...deleted].filter(id => records.has(id)));
      for (let grew = true; grew;) {
        grew = false;
        for (const [id, record] of records) if (record.owner !== undefined && gone.has(record.owner) && !gone.has(id)) { gone.add(id); grew = true; }
      }
      const kept = new Map<number, number>();
      for (const [id, record] of records) {
        if (gone.has(id)) continue;
        for (let parent = record.parent, guard = 0; parent && guard < 10_000; parent = records.get(parent.conversation)?.parent, guard++) {
          if (gone.has(parent.conversation)) kept.set(parent.conversation, Math.max(kept.get(parent.conversation) ?? 0, parent.at));
        }
      }
      const whole = [...gone].filter(id => !kept.has(id));
      const changes = { count: 0 };
      const run = (sql: string, ...params: (number | string)[]) => { changes.count += Number(connection.prepare(sql).run(...params).changes); };
      connection.exec("BEGIN IMMEDIATE");
      try {
        for (const [id, at] of kept) {
          run("DELETE FROM record_ids WHERE id IN (SELECT id FROM entries WHERE conversation_id = ? AND id > ?)", id, at);
          run("DELETE FROM entries WHERE conversation_id = ? AND id > ?", id, at);
        }
        if (whole.length) {
          const list = JSON.stringify(whole);
          const tasks = "SELECT id FROM tasks WHERE conversation_id IN (SELECT value FROM json_each(?))";
          const documents = `SELECT id FROM documents WHERE (scope_kind = 'conversation' AND owner_id IN (SELECT value FROM json_each(?))) OR (scope_kind = 'task' AND owner_id IN (${tasks}))`;
          run(`DELETE FROM document_revisions WHERE document_id IN (${documents})`, list, list);
          run(`DELETE FROM record_ids WHERE id IN (${documents})`, list, list);
          run(`DELETE FROM documents WHERE id IN (${documents})`, list, list);
          for (const table of ["entries", "submissions", "tasks"]) {
            run(`DELETE FROM record_ids WHERE id IN (SELECT id FROM ${table} WHERE conversation_id IN (SELECT value FROM json_each(?)))`, list);
            run(`DELETE FROM ${table} WHERE conversation_id IN (SELECT value FROM json_each(?))`, list);
          }
          run("DELETE FROM record_ids WHERE id IN (SELECT value FROM json_each(?))", list);
          run("DELETE FROM conversations WHERE id IN (SELECT value FROM json_each(?))", list);
        }
        connection.exec("COMMIT");
      } catch (error) {
        connection.exec("ROLLBACK");
        throw error;
      }
      if (changes.count) Log.agent.info(`DurableDatabase.erase conversations=${whole.length} partial=${kept.size} rows=${changes.count}`);
      return changes.count;
    } catch (error) {
      Log.agent.warning(`DurableDatabase.erase failed error=${String(error)}`);
      return 0;
    }
  }

  private deletedConversations(connection: DatabaseSync) {
    const document = connection.prepare(`SELECT id FROM documents WHERE kind IN ('"ox.workspace"', 'ox.workspace') AND scope_kind = 'session' AND retired_at IS NULL ORDER BY created_at DESC LIMIT 1`).get() as { id: number } | undefined;
    if (!document) return new Set<number>();
    const revisions = connection.prepare("SELECT kind, content FROM document_revisions WHERE document_id = ? AND seq >= COALESCE((SELECT MAX(seq) FROM document_revisions WHERE document_id = ? AND kind = 'base'), 0) ORDER BY seq")
      .all(document.id, document.id) as { kind: string; content: string }[];
    if (revisions[0]?.kind !== "base") return new Set<number>();
    let state: unknown = JSON.parse(revisions[0].content);
    for (const revision of revisions.slice(1)) state = this.apply(state, JSON.parse(revision.content));
    const list = (state as { deletedConversations?: unknown }).deletedConversations;
    return new Set(Array.isArray(list) ? list.filter((value): value is number => Number.isSafeInteger(value)) : []);
  }

  private apply(state: unknown, operations: unknown) {
    if (!Array.isArray(operations)) throw new Error("Unknown document delta");
    for (const operation of operations as unknown[][]) {
      const [op, path] = operation as [string, (string | number)[]];
      if (op === "r") { state = operation[1]; continue; }
      if (!Array.isArray(path)) throw new Error("Unknown document delta");
      if (op === "s" && path.length === 0) { state = operation[2]; continue; }
      const whole = op === "p" || op === "m";
      let target = state as Record<string | number, unknown>;
      for (const key of path.slice(0, whole ? path.length : -1)) target = target?.[key] as Record<string | number, unknown>;
      if (!target || typeof target !== "object") throw new Error("Unknown document delta");
      const last = path[path.length - 1];
      if (op === "s") target[last] = operation[2];
      else if (op === "d") { if (Array.isArray(target)) target.splice(Number(last), 1); else delete target[last]; }
      else if (op === "a" && typeof target[last] === "string") target[last] = (target[last] as string) + String(operation[2]);
      else if (op === "t" && typeof target[last] === "string") target[last] = (target[last] as string).slice(Number(operation[2]));
      else if (op === "p" && Array.isArray(target)) target.splice(Number(operation[2]), Number(operation[3]), ...(operation[4] as unknown[]));
      else if (op === "m" && Array.isArray(target)) {
        const copy = target.slice();
        (operation[2] as number[]).forEach((from, index) => { target[index] = copy[from]; });
      } else throw new Error("Unknown document delta");
    }
    return state;
  }

  private parent(record: string) {
    try {
      const parent = (JSON.parse(record) as { parent?: { conversationId?: unknown; at?: unknown } }).parent;
      return typeof parent?.conversationId === "number" && typeof parent.at === "number" ? { conversation: parent.conversationId, at: parent.at } : undefined;
    } catch { return undefined; }
  }

  private bind(value: Binding): SQLInputValue {
    if (value === null || typeof value === "string" || typeof value === "number") return value;
    if ("integer" in value && typeof value.integer === "string" && /^-?\d+$/.test(value.integer)) return BigInt(value.integer);
    if ("blob" in value && Array.isArray(value.blob)) return Uint8Array.from(value.blob);
    throw new Error("Unsupported SQL binding");
  }

  private value(value: SQLOutputValue): Cell {
    if (value === null || typeof value === "string" || typeof value === "number") return value;
    if (typeof value === "bigint") return value < -safeInteger || value > safeInteger ? { integer: value.toString() } : Number(value);
    return { blob: Array.from(value) };
  }
}
