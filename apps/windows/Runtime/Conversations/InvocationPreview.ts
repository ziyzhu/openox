import type { Step, StepDetail, StepSource } from "../../Windows/Shared/contracts";
import { redactSecrets } from "../Credentials/SecretAttempt";
import { bundledSkills } from "@openox/agent";
import { Log, errorText } from "../../Diagnostics/Logging";
import { newID } from "../Storage/StorageRoot";
import { Actions } from "../VM/Actions";

const preferredKeys = ["url", "title", "filename", "path", "domain", "query", "oxAttachment", "oxProfileID", "items", "truncated", "oldText", "newText", "text", "content"];
const maximumCalls = 256;
const maximumPreviewBytes = 64 * 1024;
const argumentBytes = 8 * 1024;
const resultBytes = 4 * 1024;
const sourceLimit = 12;
const size = (value: string) => Buffer.byteLength(JSON.stringify(value));

type RecordedStep = Step & Omit<StepDetail, "name" | "purpose" | "state">;
export type RecordedTrace = { steps: RecordedStep[]; omitted: number };

function shorten(text: string, characters: number, bytes = Infinity) {
  const points = [...text];
  let value = points.slice(0, characters).join("");
  while (value && size(value) > bytes) value = [...value].slice(0, Math.floor([...value].length * Math.min(0.9, bytes / size(value)))).join("");
  return { value, shortened: value.length < text.length };
}

function preview(input: unknown, limit: number) {
  let remaining = Math.max(0, limit);
  let shortened = false;
  let nodes = 0;
  const read = (value: unknown, depth: number): unknown => {
    if (depth >= 8 || nodes >= 128 || remaining < 2) { shortened = true; return undefined; }
    nodes += 1;
    if (typeof value === "string") {
      const part = shorten(value, remaining, remaining);
      remaining -= size(part.value);
      shortened ||= part.shortened;
      return part.value;
    }
    if (!value || typeof value !== "object") { remaining -= String(value).length; return value; }
    remaining -= 2;
    const list = Array.isArray(value);
    const fields = value as Record<string, unknown>;
    const keys = list ? value.slice(0, 16).map((_, index) => String(index))
      : [...preferredKeys.filter(key => Object.hasOwn(fields, key)), ...Object.keys(fields).filter(key => !preferredKeys.includes(key))].slice(0, 32);
    const result: [string, unknown][] = [];
    for (const key of keys) {
      if (!list && size(key) > 512) { shortened = true; continue; }
      remaining -= list ? 1 : size(key) + 2;
      const child = remaining > 2 ? read(fields[key], depth + 1) : undefined;
      if (child === undefined && fields[key] !== undefined) break;
      result.push([key, child]);
    }
    shortened ||= result.length !== Object.keys(fields).length;
    return list ? result.map(([, child]) => child) : Object.fromEntries(result);
  };
  let source: unknown;
  try { source = JSON.parse(JSON.stringify(input ?? null)); } catch { source = String(input); }
  const value = read(source, 0);
  return { text: value === undefined || value === null || typeof value === "object" && !Object.keys(value).length ? undefined : JSON.stringify(value, null, 2),
    shortened, bytes: limit - remaining };
}

function pathSource(name: string, path: string): StepSource | undefined {
  const parts = path.replace(/^\//, "").split("/");
  if (parts[0] === "repositories" && parts.length >= 5) return { kind: "service", value: (parts[2] === "ios" ? "device" : parts[2]!) + ":" + parts[3] };
  if (parts[0] === "repositories" && parts.length >= 2) return { kind: "repository", value: parts[1]! };
  if (parts[0] === "conversations" && parts.length === 3 && ["conversation.json", "turns.jsonl"].includes(parts[2]!)) return { kind: "conversation", value: parts[1]! };
  if (parts[0] === "skills" && parts.length === 3 && parts[2] === "SKILL.md") {
    if (name !== "ox.fs.read") return { kind: "skill", value: parts[1]!, changed: true };
    return bundledSkills.some(skill => skill.name === parts[1]) ? undefined : { kind: "skill", value: parts[1]! };
  }
  return { kind: "file", value: path };
}

const serviceSource = (value: string): StepSource => ({ kind: "service", value: value.replace(/^ios:/, "device:") });
const text = (value: unknown, key: string) => {
  const field = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  return typeof field === "string" && field && field.length <= 1024 ? field : undefined;
};

function sources(name: string, args: unknown, result?: unknown): StepSource[] {
  const query = text(args, "query")?.slice(0, 128);
  const domain = text(args, "domain") ?? text(args, "service");
  switch (name) {
    case "ox.fs.read": case "ox.fs.write": case "ox.fs.edit": {
      const path = text(args, "path");
      const source = path && pathSource(name, path);
      return source ? [source] : [];
    }
    case "ox.web.fetch": {
      const url = text(result, "url") ?? text(args, "url");
      return url && URL.canParse(url) ? [{ kind: "web", value: url, label: text(result, "title")?.trim() }] : [];
    }
    case "ox.web.search": {
      const found = (result as { results?: unknown } | undefined)?.results ?? (args as { services?: unknown } | undefined)?.services;
      const services = Array.isArray(found) ? found.flatMap(item => typeof item === "string" ? [item] : text(item, "service") ?? []) : [];
      const websites = services.filter(service => service.startsWith("web:"));
      return websites.length ? [...new Set(websites)].slice(0, sourceLimit).map(serviceSource) : query ? [{ kind: "results", value: query }] : [];
    }
    case "ox.conversation.start": {
      const id = (result as { id?: unknown } | undefined)?.id;
      return typeof id === "string" || typeof id === "number" ? [{ kind: "conversation", value: String(id), label: text(args, "title") ?? "New conversation", changed: true }] : [];
    }
    case "ox.service.find": return query ? [{ kind: "results", value: query }] : [];
    case "ox.service.invoke": {
      const qualified = text(args, "name");
      return qualified ? [serviceSource(qualified.slice(0, qualified.lastIndexOf(":")))] : [];
    }
    default: return /^ox\.service\.(?:attach|detach|validate|signIn|solve|pay|inspect)$/.test(name) && domain ? [serviceSource(domain)] : [];
  }
}

export class InvocationTrace {
  private readonly recorded: { step: RecordedStep; args: unknown }[] = [];
  private omitted = 0;
  private remaining = maximumPreviewBytes;
  private readonly secrets: string[] = [];

  constructor(private readonly changed: () => void) {}

  get entries() { return this.recorded.map(({ step: { id, name, state } }) => ({ id, name, state })); }
  get omittedCalls() { return this.omitted; }
  get trace(): RecordedTrace { return { steps: redactSecrets(this.recorded.map(({ step }) => step), this.secrets) as RecordedStep[], omitted: this.omitted }; }

  redact(values: readonly string[]) { this.secrets.push(...values); }

  begin(name: string, args: unknown) {
    const id = newID();
    if (this.recorded.length >= maximumCalls) { this.omitted += 1; return { id, succeed: () => {}, fail: () => {} }; }
    const { purpose: given, ...fields } = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const qualified = name === "ox.service.invoke" && typeof fields.name === "string" ? `${name}(${fields.name})` : name;
    const input = this.capture(fields, argumentBytes);
    const step: RecordedStep = { id, name: qualified, purpose: typeof given === "string" && given.trim() ? shorten(given, 500).value : Actions.label(name) ?? name,
      state: "running", sources: sources(name, args), input: input.text, inputShortened: input.shortened || undefined };
    this.recorded.push({ step, args });
    this.changed();
    return {
      id,
      succeed: (value: unknown) => {
        const output = this.capture(value, resultBytes);
        Object.assign(step, { state: "succeeded", sources: sources(name, args, value), output: output.text, outputShortened: output.shortened || undefined });
        this.changed();
      },
      fail: (error: unknown) => {
        const message = shorten(errorText(error), 500);
        Object.assign(step, { state: "failed", error: message.value, outputShortened: message.shortened || undefined });
        this.changed();
      },
    };
  }

  finish() {
    for (const { step } of this.recorded) if (step.state === "running") Object.assign(step, { state: "failed", error: "Interrupted" });
    if (this.recorded.length) Log.session.info(`Conversation.invocation trace completed recorded=${this.recorded.length} omitted=${this.omitted} previewBytes=${maximumPreviewBytes - this.remaining}`);
    return this.trace;
  }

  private capture(value: unknown, limit: number) {
    const result = preview(value, Math.min(limit, this.remaining));
    this.remaining = Math.max(0, this.remaining - result.bytes);
    return result;
  }
}

export const stepSummary = ({ id, name, purpose, state, sources }: RecordedStep): Step => ({ id, name, purpose, state, ...sources?.length ? { sources } : {} });

export function storedTrace(details: unknown): RecordedTrace | undefined {
  if (typeof details !== "string") return;
  try {
    const trace = (JSON.parse(Buffer.from(details, "base64").toString("utf8")) as { trace?: RecordedTrace }).trace;
    return Array.isArray(trace?.steps) ? trace : undefined;
  } catch { return; }
}
