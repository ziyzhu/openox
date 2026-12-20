import { CodemodeSandbox, loadQuickJSWasm, type CodemodeOutputItem, type CodemodeSandboxOptions } from "@earendil-works/pi-codemode";
import { join } from "node:path";
import { Log, errorText } from "../../Diagnostics/Logging";
import { OxFunctionCatalog } from "./OxFunctionCatalog";
import { OxFunctionError, type OxFunctionErrorValue } from "./OxFunctionError";
import { fileBytes } from "../Storage/StorageRoot";


const wasm = loadQuickJSWasm(join(__dirname, "quickjs.wasm"));
let active = 0;
export function sandbox(options: CodemodeSandboxOptions = {}) {
  return new CodemodeSandbox({
    wasm, workerUrl: join(__dirname, "code-worker.cjs"), memoryLimitBytes: 64 * 1024 * 1024,
    acquireWorker() {
      if (active >= 8) throw new Error("The desktop is already running its maximum number of Code Mode tasks");
      active++;
      return () => { active--; };
    },
    ...options,
  });
}

export interface DurableProfile {
  readonly profileID: string;
  command<T = unknown>(value: Record<string, unknown>): Promise<T>;
  writeFile(data: Uint8Array, path: string): Promise<{ file?: unknown; reference?: unknown } & Record<string, unknown>>;
  readFile(file: Record<string, unknown>): Promise<Uint8Array>;
  fileSystem(owner: FileBackendOwner, reference: { profileID: string; conversationID: number } | null, operation: string, args: Record<string, unknown>,
    mounts: { path: string; access: "readOnly" | "readWrite" }[], signal?: AbortSignal): Promise<unknown>;
}

export interface FileBackendOwner {
  fileBackend(operation: string, path: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ value?: unknown; error?: { code: string; message: string } }>;
}

type FileMount = { path: string; access: "readOnly" | "readWrite" };
type ConversationReference = { profileID: string; conversationID: number };

export type DurableSession = {
  profileID: string;
  runtime: {
    command<T = unknown>(value: Record<string, unknown>): Promise<T>;
    writeFile(data: Uint8Array, path: string, signal?: AbortSignal): Promise<unknown>;
    readFile(file: Record<string, unknown>, signal?: AbortSignal): Promise<Uint8Array>;
  };
  host: {
    fileSystem(owner: { fileBackend(operation: string, path: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> },
      runtime: never, profileID: string, reference: Record<string, unknown> | null, operation: string, args: Record<string, unknown>,
      mounts: { path: string; access: string }[], signal?: AbortSignal): Promise<unknown>;
  };
};

export function durableProfile(session: DurableSession): DurableProfile {
  const runtime = session.runtime;
  const host = session.host as { fileSystem(owner: FileBackendOwner, runtime: DurableSession["runtime"], profileID: string,
    reference: ConversationReference | null, operation: string, args: Record<string, unknown>, mounts: FileMount[], signal?: AbortSignal): Promise<unknown> };
  return {
    profileID: session.profileID,
    command: value => runtime.command(value),
    writeFile: async (data, path) => await runtime.writeFile(data, path) as { file?: unknown; reference?: unknown } & Record<string, unknown>,
    readFile: file => runtime.readFile(file),
    fileSystem: (owner, reference, operation, args, mounts, signal) => host.fileSystem(owner, runtime, session.profileID, reference, operation, args, mounts, signal),
  };
}

export type VirtualMachineLog = { level: string; message: string };
export type VirtualMachineOutput = { value?: unknown; logs: VirtualMachineLog[] };
export type VirtualMachineBridge = (name: string, options: unknown, signal: AbortSignal) => Promise<unknown>;
export type VirtualMachineImage = { mimeType: string; data: Uint8Array };

export class VirtualMachineError extends Error {
  constructor(readonly failure: { kind: "noContext" } | { kind: "js"; failure?: OxFunctionErrorValue } | { kind: "timeout"; seconds: number },
    message: string, readonly logs: VirtualMachineLog[] = []) {
    super(message);
  }

  static timeout(seconds: number, logs: VirtualMachineLog[]) {
    return new VirtualMachineError({ kind: "timeout", seconds }, `snippet timed out after ${Math.trunc(seconds)}s`, logs);
  }

  static js(message: string, logs: VirtualMachineLog[], failure?: OxFunctionErrorValue) {
    return new VirtualMachineError({ kind: "js", failure }, message, logs);
  }
}

const webFetchMaximumBytes = 10 * 1024 * 1024;
const maxEncodedImageBytes = Math.floor((webFetchMaximumBytes + 2) / 3) * 4;
const levelSeparator = "\u0000";

function preludeSource() {
  const catalog = JSON.stringify(OxFunctionCatalog.build());
  const helpText = JSON.stringify(OxFunctionCatalog.buildHelpText());
  const namespaceHelpText = JSON.stringify(OxFunctionCatalog.buildNamespaceHelpText());
  const searchIndex = JSON.stringify(OxFunctionCatalog.searchIndex);
  return String.raw`(() => {
const __oxNativeCall = __oxNative;
const __oxNativeImage = __oxImageNative;
const __oxEmit = globalThis.console.log;
const __oxHelpCatalog = ${catalog};
const __oxHelpTextCatalog = ${helpText};
const __oxNamespaceHelpTextCatalog = ${namespaceHelpText};
const __oxFunctionError = value => value !== null && typeof value === 'object' && typeof value.code === 'string' && typeof value.message === 'string' && typeof value.recovery === 'string'
  ? { code: value.code, message: value.message, recovery: value.recovery } : null;
const __oxErrorString = value => {
  const failure = __oxFunctionError(value);
  let message;
  try { message = failure ? JSON.stringify(failure) : String(value); } catch { message = 'unknown JavaScript error'; }
  const stack = value !== null && typeof value === 'object' && typeof value.stack === 'string' ? value.stack : '';
  const frames = stack.split('\n').filter(line => line.trim() && line.includes('codemode.js')).join('\n');
  if (!frames) return message;
  return frames.startsWith(message) ? frames : message + '\n' + frames;
};
const __oxLogString = value => {
  if (value instanceof Error) return __oxErrorString(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {}
  return String(value);
};
const __oxSettle = async pending => {
  const result = await pending;
  if (result.ok) return result.value;
  throw Object.assign(new Error(result.failure.message), result.failure);
};
const __oxCall = (name, value) => __oxSettle(__oxNativeCall(name, value));
const console = Object.freeze({
  log: (...a) => __oxEmit('log${levelSeparator}' + a.map(__oxLogString).join(' ')),
  info: (...a) => __oxEmit('info${levelSeparator}' + a.map(__oxLogString).join(' ')),
  warn: (...a) => __oxEmit('warn${levelSeparator}' + a.map(__oxLogString).join(' ')),
  error: (...a) => __oxEmit('error${levelSeparator}' + a.map(__oxLogString).join(' ')),
  debug: (...a) => __oxEmit('debug${levelSeparator}' + a.map(__oxLogString).join(' ')),
});
const __oxHelpDetail = name => {
  const help = __oxHelpTextCatalog[name];
  return help == null ? '' : '\n\nFull help:\n' + help;
};
const __oxValueType = value => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
  return typeof value;
};
const __oxMatchesType = (value, type) => {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
};
const __oxValidationError = (value, schema, path) => {
  if (schema == null || typeof schema !== 'object') return null;
  for (const keyword of ['oneOf', 'anyOf', 'allOf']) {
    if (!Array.isArray(schema[keyword])) continue;
    const errors = schema[keyword].map(candidate => __oxValidationError(value, candidate, path));
    const matches = errors.filter(error => error == null).length;
    if (keyword === 'oneOf' && matches !== 1 || keyword === 'anyOf' && matches === 0 || keyword === 'allOf' && matches !== errors.length) {
      const selected = schema[keyword].findIndex(candidate => {
        const discriminators = Object.entries(candidate.properties ?? {}).filter(([, field]) => field.const !== undefined || Array.isArray(field.enum));
        return discriminators.length > 0 && discriminators.every(([key, field]) => __oxValidationError(value?.[key], field, key) == null);
      });
      return (selected < 0 ? errors.find(error => error != null) : errors[selected]) ?? (path || 'value') + ' must match exactly one alternative.';
    }
  }
  if (schema.not != null && __oxValidationError(value, schema.not, path) == null) return (path || 'value') + ' contains a forbidden combination.';
  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !Object.is(schema.const, value)) return (path || 'value') + ' must equal ' + JSON.stringify(schema.const) + '.';
  const types = schema.type == null ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length && !types.some(type => __oxMatchesType(value, type))) {
    const expected = types.map(type => type === 'integer' ? 'an integer' : 'a ' + type).join(' or ');
    return (path || 'value') + ' must be ' + expected + '; got ' + __oxValueType(value) + '.';
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => Object.is(candidate, value))) {
    return (path || 'value') + ' must be one of ' + schema.enum.map(candidate => JSON.stringify(candidate)).join(', ') + '.';
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, required) || value[required] === undefined) {
        return "'" + (path ? path + '.' : '') + required + "' is required.";
      }
    }
    if (schema.additionalProperties === false) {
      const unknown = Object.keys(value).filter(key => !Object.prototype.hasOwnProperty.call(properties, key));
      if (unknown.length) return "unknown option '" + unknown.sort().join(', ') + "'.";
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || !Object.prototype.hasOwnProperty.call(properties, key)) continue;
      const error = __oxValidationError(item, properties[key], path ? path + '.' + key : key);
      if (error != null) return error;
    }
  }
  if (Array.isArray(value) && schema.items != null) {
    if (schema.minItems != null && value.length < schema.minItems || schema.maxItems != null && value.length > schema.maxItems) {
      const range = schema.minItems != null && schema.maxItems != null
        ? schema.minItems + '–' + schema.maxItems
        : schema.minItems != null ? 'at least ' + schema.minItems : 'at most ' + schema.maxItems;
      return "'" + path + "' must contain " + range + ' items.';
    }
    if (schema.uniqueItems === true && new Set(value.map(item => JSON.stringify(item))).size !== value.length) {
      return "'" + path + "' must contain unique items.";
    }
    for (let index = 0; index < value.length; index += 1) {
      const error = __oxValidationError(value[index], schema.items, path + '[' + index + ']');
      if (error != null) return error;
    }
  }
  if (typeof value === 'string') {
    if (schema.pattern != null && !new RegExp(schema.pattern).test(value)) return "'" + path + "' must match " + schema.pattern + '.';
    if (schema.minLength != null && value.length < schema.minLength || schema.maxLength != null && value.length > schema.maxLength) {
      const range = schema.minLength != null && schema.maxLength != null
        ? schema.minLength + '–' + schema.maxLength
        : schema.minLength != null ? 'at least ' + schema.minLength : 'at most ' + schema.maxLength;
      return "'" + path + "' must contain " + range + ' characters.';
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) return "'" + path + "' must be at least " + schema.minimum + '.';
    if (schema.maximum != null && value > schema.maximum) return "'" + path + "' must be at most " + schema.maximum + '.';
  }
  return null;
};
const __oxOptions = (value, name) => {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new TypeError(name + ' expects one options object.' + __oxHelpDetail(name)), { code: 'invalid_argument', recovery: 'Use ' + name + '.help() and pass one options object matching its input schema.' });
  }
  const error = __oxValidationError(value, __oxHelpCatalog[name]?.inputSchema, '');
  if (error != null) throw Object.assign(new TypeError(name + ': ' + error + __oxHelpDetail(name)), { code: 'invalid_argument', recovery: 'Correct the reported fields using ' + name + '.help() before calling again.' });
  return value;
};
${OxFunctionCatalog.oxSource()}
const __oxAttachHelp = (value, prefix = 'ox') => {
  Object.defineProperty(value, 'help', {
    value: () => __oxNamespaceHelpTextCatalog[prefix],
    enumerable: false,
    writable: false,
    configurable: false,
  });
  for (const [key, member] of Object.entries(value)) {
    const name = prefix + '.' + key;
    if (typeof member === 'function') {
      const normalizeError = error => {
        const failure = error instanceof Error ? error : new Error(String(error));
        Object.defineProperty(failure, 'message', { value: failure.message, enumerable: true, writable: true, configurable: true });
        if (typeof failure.code !== 'string') failure.code = 'operation_failed';
        if (typeof failure.recovery !== 'string') failure.recovery = 'Inspect the resource and ' + name + '.help(). Verify possible effects before retrying a write; do not repeat a cancelled or denied user interaction.';
        Object.defineProperty(failure, 'toJSON', { value: () => ({ code: failure.code, message: failure.message, recovery: failure.recovery }), configurable: true });
        return failure;
      };
      const wrapped = (...args) => {
        try {
          const result = member(...args);
          return result instanceof Promise ? result.catch(error => { throw normalizeError(error); }) : result;
        } catch (error) { throw normalizeError(error); }
      };
      value[key] = wrapped;
      const schema = __oxHelpCatalog[name];
      if (schema != null) {
        Object.defineProperty(wrapped, 'help', {
          value: () => __oxHelpTextCatalog[name],
          enumerable: false,
          writable: false,
          configurable: false,
        });
      }
    } else if (member != null && typeof member === 'object') {
      __oxAttachHelp(member, name);
    }
  }
};
__oxAttachHelp(ox);
Object.defineProperty(globalThis, 'ox', { value: ox, writable: false, configurable: false });
(() => {
  const index = ${searchIndex};
  const stop = new Set(['a', 'an', 'and', 'by', 'for', 'from', 'in', 'of', 'on', 'or', 'ox', 'the', 'to', 'with']);
  const terms = text => (text.normalize('NFC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .filter(word => !stop.has(word))
    .map(word => {
      if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
      if (word.length > 4 && /(ches|shes|sses|xes|zes)$/.test(word)) return word.slice(0, -2);
      return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
    });
  const indexDocument = ({ name, description, text, namespaceText }) => {
    const words = terms(text);
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    const localName = name.split('.').at(-1);
    return { name, description, localName, localTerms: terms(localName), nameTerms: new Set(terms(name)),
      namespaceTerms: new Set(terms(namespaceText)), counts, length: words.length };
  };
  let documents;
  Object.defineProperty(globalThis, 'searchTools', {
    value: async (query, options = {}) => {
      if (typeof query !== 'string' || query.length > 512) throw new TypeError('searchTools() expects a query string of at most 512 characters');
      if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('searchTools() expects an options object');
      const { limit = 8, namespace } = options;
      if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('searchTools() limit must be a positive integer');
      if (namespace !== undefined && typeof namespace !== 'string') throw new TypeError('searchTools() namespace must be a string');
      const scope = namespace?.trim();
      const prefix = !scope || scope === 'ox' || scope.startsWith('ox.') ? scope : 'ox.' + scope;
      const exactName = query.trim().toLowerCase();
      const queryTerms = new Set(terms(query));
      if (!queryTerms.size) return [];
      documents ??= index.map(indexDocument);
      const candidates = prefix ? documents.filter(tool => tool.name.startsWith(prefix + '.')) : documents;
      if (!candidates.length) return [];
      const averageLength = candidates.reduce((sum, tool) => sum + tool.length, 0) / candidates.length || 1;
      const idf = [...queryTerms].map(term => {
        const frequency = candidates.filter(tool => tool.nameTerms.has(term) || tool.counts.has(term) || tool.namespaceTerms.has(term)).length;
        return [term, Math.log1p((candidates.length - frequency + 0.5) / (frequency + 0.5))];
      });
      const localNameBonus = idf.reduce((sum, [, weight]) => sum + weight, 0);
      const matches = [];
      for (const { name, description, localName, localTerms, nameTerms, namespaceTerms, counts, length } of candidates) {
        const normalization = 1.2 * (0.25 + 0.75 * length / averageLength);
        let covered = 0, score = 0;
        for (const [term, weight] of idf) {
          const count = counts.get(term) ?? 0;
          const relevance = (nameTerms.has(term) ? 3 : 0) + (namespaceTerms.has(term) ? 0.5 : 0)
            + 2.2 * count / (count + normalization);
          if (relevance) { covered++; score += weight * relevance; }
        }
        if (covered) {
          if (localTerms.length && localTerms.every(term => queryTerms.has(term))) score += localNameBonus;
          const exact = exactName === name.toLowerCase() || exactName === localName.toLowerCase();
          matches.push({ name, description, covered, score, exact });
        }
      }
      return matches.sort((a, b) => b.exact - a.exact || b.covered - a.covered || b.score - a.score)
        .slice(0, limit).map(({ name, description }) => ({ name, description }));
    }, writable: false, configurable: false,
  });
})();
let __oxImageQueue = Promise.resolve();
const image = async (value) => {
  if (value && typeof value === 'object' && typeof value.image_url === 'string') value = value.image_url;
  if (typeof value === 'string') {
    const prefix = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(value);
    if (prefix) value = { type: 'image', mimeType: prefix[1], data: value.slice(prefix[0].length) };
  }
  const { type, mimeType, data } = value ?? {};
  if (type !== 'image' || typeof mimeType !== 'string' ||
      !/^image\/[a-z0-9.+-]+$/i.test(mimeType) || typeof data !== 'string') {
    throw new TypeError('image() expects an image block or a Base64 image data URL');
  }
  if (data.length > ${maxEncodedImageBytes}) throw new RangeError('image() exceeds the 10 MiB per-source limit');
  const emitted = __oxImageQueue.then(() => __oxSettle(__oxNativeImage(mimeType.toLowerCase(), data)));
  __oxImageQueue = emitted.catch(() => {});
  await emitted;
};
const __oxJSON = value => {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? undefined : JSON.parse(json);
  } catch (error) { return String(value); }
};
return body => Promise.resolve().then(() => body(console, image)).then(
  value => ({ ok: true, value: __oxJSON(value) }),
  error => ({ ok: false, error: __oxErrorString(error), failure: __oxFunctionError(error) }));
})()`;
}

let prelude: string | undefined;

function wrap(source: string) {
  prelude ??= JSON.stringify(preludeSource());
  return `return await (0, eval)(${prelude})((console, image, text, exit, store, load, tools, ALL_TOOLS, __oxNative, __oxImageNative) => (async () => {${source}\n})());`;
}

export const userWaits = new WeakMap<AbortSignal, { suspendTimeout(): void; resumeTimeout(): void }>();

class RunHandle {
  private state: { kind: "running"; suspensions: number; suspendedAt?: number; suspended: number } | { kind: "settled" } = { kind: "running", suspensions: 0, suspended: 0 };
  private readonly started = performance.now();
  private timer?: ReturnType<typeof setTimeout>;
  readonly expired = new AbortController();

  constructor(private readonly timeout: number) {}

  get isSettled() { return this.state.kind === "settled"; }

  start() {
    const tick = () => {
      if (this.state.kind === "settled") return;
      const remaining = this.remaining();
      if (remaining <= 0) {
        this.expired.abort(new Error("timeout"));
        return;
      }
      this.timer = setTimeout(tick, remaining * 1000);
    };
    tick();
  }

  suspendTimeout() {
    if (this.state.kind !== "running") return;
    this.state.suspensions += 1;
    if (this.state.suspensions === 1) this.state.suspendedAt = performance.now();
  }

  resumeTimeout() {
    if (this.state.kind !== "running" || this.state.suspensions === 0) return;
    this.state.suspensions -= 1;
    if (this.state.suspensions > 0 || this.state.suspendedAt === undefined) return;
    this.state.suspended += performance.now() - this.state.suspendedAt;
    this.state.suspendedAt = undefined;
  }

  settle() {
    this.state = { kind: "settled" };
    clearTimeout(this.timer);
  }

  elapsedMs() { return Math.round(performance.now() - this.started); }

  private remaining() {
    if (this.state.kind !== "running") return 0;
    const current = this.state.suspendedAt === undefined ? 0 : performance.now() - this.state.suspendedAt;
    return this.timeout - (performance.now() - this.started - this.state.suspended - current) / 1000;
  }
}

function collectLogs(output: CodemodeOutputItem[]) {
  const logs: VirtualMachineLog[] = [];
  let bytes = 0;
  for (const item of output) {
    if (item.type !== "text") continue;
    const separator = item.console ? item.text.indexOf(levelSeparator) : -1;
    const log = separator < 0 ? { level: "log", message: item.text } : { level: item.text.slice(0, separator), message: item.text.slice(separator + 1) };
    const size = Buffer.byteLength(log.message) + Buffer.byteLength(log.level) + 4;
    if (bytes + size > fileBytes) return { logs, bytes, exceeded: true };
    bytes += size;
    logs.push(log);
  }
  return { logs, bytes, exceeded: false };
}

type SandboxFactory = (options: CodemodeSandboxOptions) => Pick<CodemodeSandbox, "execute" | "close">;

export class VirtualMachine {
  static readonly defaultTimeout = 60;

  constructor(private readonly makeSandbox: SandboxFactory = sandbox) {}

  async run(source: string, bridge: VirtualMachineBridge,
    options: { timeout?: number; signal?: AbortSignal; imageOutput?: (image: VirtualMachineImage) => void } = {}): Promise<VirtualMachineOutput> {
    const timeout = options.timeout ?? VirtualMachine.defaultTimeout;
    const handle = new RunHandle(timeout);
    const unavailable: OxFunctionErrorValue = { code: "runtime_unavailable", message: "The execution's runtime bridge is no longer available.",
      recovery: "Start a new execution. Inspect any possible effects before retrying a write." };
    const settle = async (body: () => Promise<unknown>, signal: AbortSignal, suspendsTimeout: boolean) => {
      if (handle.isSettled) return { ok: false, failure: unavailable };
      if (suspendsTimeout) handle.suspendTimeout();
      try {
        const value = await body();
        signal.throwIfAborted();
        return { ok: true, value: value ?? null };
      } catch (error) {
        return { ok: false, failure: OxFunctionError.from(error).value };
      } finally {
        if (suspendsTimeout) handle.resumeTimeout();
      }
    };
    const imageOutput = options.imageOutput;
    const vm = this.makeSandbox({ timeoutMs: Infinity, globals: [
      { name: "__oxNative", spread: true, execute: (args, context) => {
        const [name, value] = args as [string, unknown];
        const signal = AbortSignal.any([context.signal, handle.expired.signal]);
        userWaits.set(signal, handle);
        return settle(() => bridge(String(name), value, signal), signal, OxFunctionCatalog.suspendsTimeout(String(name)));
      } },
      { name: "__oxImageNative", spread: true, execute: (args, context) => {
        const [mimeType, base64] = args as [string, string];
        return settle(async () => {
          if (!imageOutput) throw new Error("image() is unavailable in this execution.");
          if (typeof base64 !== "string" || base64.length > maxEncodedImageBytes) throw new Error("Attachments: exceeded the attachment size limit (10 MiB per source, 20 MiB per execution)");
          const data = Buffer.from(base64, "base64");
          if (!String(mimeType).startsWith("image/") || !data.length || data.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "")) {
            throw new Error("Attachments: source was not a supported raster image");
          }
          imageOutput({ mimeType: String(mimeType), data });
          Log.agent.info(`snippet image output mimeType=${mimeType} bytes=${data.byteLength}`);
          return null;
        }, context.signal, false);
      } },
    ] });
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), handle.expired.signal]);
    Log.agent.info(`snippet run start bytes=${Buffer.byteLength(source)}`);
    handle.start();
    try {
      const result = await vm.execute(wrap(source), { signal });
      const collected = collectLogs(result.output);
      if (handle.expired.signal.aborted) {
        Log.agent.error(`snippet timed out after ${Math.trunc(timeout)}s ms=${handle.elapsedMs()} bridgeLogs=${collected.logs.length}`);
        throw VirtualMachineError.timeout(timeout, collected.logs);
      }
      if (options.signal?.aborted) {
        Log.agent.info(`snippet cancelled ms=${handle.elapsedMs()} bridgeLogs=${collected.logs.length}`);
        throw options.signal.reason instanceof Error ? options.signal.reason : new DOMException("The operation was aborted.", "AbortError");
      }
      if (collected.exceeded) {
        throw VirtualMachineError.js("JavaScript console output exceeds the 32 MiB memory safety limit. Filter results before printing.", collected.logs);
      }
      if (!result.ok) {
        const message = result.error.kind === "script" ? result.error.stack ?? result.error.message : result.error.message;
        Log.agent.error(`snippet rejected ms=${handle.elapsedMs()} kind=${result.error.kind}: ${message}`);
        throw result.error.kind === "sandbox" ? new VirtualMachineError({ kind: "noContext" }, "snippet runtime: " + message, collected.logs)
          : VirtualMachineError.js(message, collected.logs);
      }
      const outcome = result.value as { ok: true; value?: unknown } | { ok: false; error: string; failure: OxFunctionErrorValue | null } | undefined;
      if (outcome?.ok === false) {
        Log.agent.error(`snippet rejected ms=${handle.elapsedMs()}: ${outcome.error}`);
        throw VirtualMachineError.js(outcome.error, collected.logs, outcome.failure ?? undefined);
      }
      const value = outcome && "value" in outcome ? outcome.value : undefined;
      const returnBytes = value === undefined ? 0 : Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
      if (collected.bytes + returnBytes > fileBytes) {
        Log.agent.error(`snippet return exceeds output safety limit ms=${handle.elapsedMs()} logs=${collected.logs.length}`);
        throw VirtualMachineError.js("JavaScript output, including the return value, exceeds the 32 MiB memory safety limit. Filter results before returning.", collected.logs);
      }
      Log.agent.info(`snippet run ok ms=${handle.elapsedMs()} logs=${collected.logs.length}`);
      return { value, logs: collected.logs };
    } catch (error) {
      if (!(error instanceof VirtualMachineError) && !(error instanceof Error && error.name === "AbortError")) {
        Log.agent.error(`snippet: failed to run error=${errorText(error)}`);
      }
      throw error;
    } finally {
      handle.settle();
      await vm.close();
    }
  }
}
