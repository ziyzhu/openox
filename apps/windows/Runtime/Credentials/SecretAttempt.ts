import type { SecretInputReference, SecretInputs } from "./SecretInputs";

type SecretValue = string | Record<string, string>;

export function redactSecrets(input: unknown, values: readonly string[]): unknown {
  const secrets = [...new Set(values.flatMap(value => [value, value.trim()]))].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!secrets.length) return input;
  const formsFor = (value: string) => {
    const utf8 = Buffer.from(value);
    const base64 = utf8.toString("base64");
    const encoded = encodeURIComponent(value.toWellFormed());
    return [value, base64, base64.replace(/=+$/, ""), utf8.toString("base64url"),
      new URLSearchParams({ value }).toString().slice(6), encoded.replace(/%[\dA-F]{2}/g, char => char.toLowerCase()), encoded];
  };
  const alternatives = (values: string[]) => [...new Set(values.flatMap(formsFor))].sort((a, b) => b.length - a.length)
    .map(form => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const long = alternatives(secrets.filter(value => value.length >= 4));
  const short = alternatives(secrets.filter(value => value.length < 4));
  const bounded = short ? `(?<![\\p{L}\\p{N}_])(?:${short})(?![\\p{L}\\p{N}_])` : "";
  const inline = alternatives(secrets.filter(value => value.length < 4 && !/^\p{L}+$/u.test(value)));
  const namePattern = new RegExp([long, bounded].filter(Boolean).join("|"), "gu");
  const valuePattern = new RegExp([long, bounded, inline].filter(Boolean).join("|"), "gu");
  const redactText = (value: string, pattern: RegExp) => secrets.includes(value) ? "[redacted]" : value.replace(pattern, "[redacted]");
  const redact = (value: unknown): unknown => {
    if (typeof value === "string") return redactText(value, valuePattern);
    if (typeof value === "number" && secrets.some(secret => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(secret.trim()) && Number(secret) === value)) return "[redacted]";
    if (typeof value === "boolean" && secrets.includes(String(value))) return "[redacted]";
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, field]) => [redactText(name, namePattern), redact(field)]));
    return value;
  };
  return redact(input);
}

function reference(value: unknown): SecretInputReference | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "$secret")) return;
  const fields = value as Record<string, unknown>;
  if (typeof fields.$secret !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(fields.$secret) ||
    (fields.field !== undefined && (typeof fields.field !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(fields.field))) ||
    Object.keys(fields).some(name => !["$secret", "field", "serviceID"].includes(name))) throw new Error("Invalid secret reference.");
  return { $secret: fields.$secret, field: fields.field };
}

function identity(ref: SecretInputReference) { return JSON.stringify([ref.$secret, ref.field]); }

function visit(value: unknown, transform: (ref: SecretInputReference) => unknown): unknown {
  const ref = reference(value);
  if (ref) return transform(ref);
  if (Array.isArray(value)) return value.map(item => visit(item, transform));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, transform)]));
  return value;
}

export class SecretAttempt {
  static references(input: unknown) {
    const refs = new Map<string, SecretInputReference>();
    visit(input, ref => refs.set(identity(ref), ref));
    return [...refs.values()];
  }

  static qualify(input: unknown, serviceID: string) {
    return visit(input, ref => ({ $secret: ref.$secret, ...(ref.field !== undefined ? { field: ref.field } : {}), serviceID }));
  }

  private readonly values = new Map<string, SecretValue>();

  constructor(private readonly serviceID: string, private readonly signal?: AbortSignal, private readonly checkScope?: () => void, private readonly destination?: string) {}

  async prepare(input: unknown, refs: SecretInputReference[], scope: string, inputs: SecretInputs,
    saved: (key: string, field?: string) => Promise<SecretValue>, check: () => void) {
    for (const ref of refs) {
      check();
      const { $secret, field } = ref;
      const value = $secret.startsWith("ox.input.") ? inputs.resolve(ref, this.serviceID, scope, this.destination) : await saved($secret, field);
      check();
      this.values.set(identity(ref), value);
    }
    check();
    return SecretAttempt.qualify(input, this.serviceID);
  }

  hasReference(input: unknown) { return !!reference(input); }

  retrieve(input: unknown) {
    this.signal?.throwIfAborted();
    this.checkScope?.();
    const ref = reference(input);
    const value = ref && this.values.get(identity(ref));
    if (value === undefined) throw new Error("The secret was not passed to this action.");
    return value;
  }

  substitute(input: unknown) { return visit(input, ref => this.retrieve(ref)); }

  redact(input: unknown): unknown {
    return redactSecrets(input, [...this.values.values()].flatMap(value => typeof value === "string" ? [value] : Object.values(value)));
  }

  clear() { this.values.clear(); }
}
