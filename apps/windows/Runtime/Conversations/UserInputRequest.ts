import type { SecretInputReference, SecretInputs } from "../Credentials/SecretInputs";

type FieldKind = "text" | "secure" | "code";
type ContentType = "username" | "password" | "oneTimeCode";
type InputField = { name: string; label: string; kind?: FieldKind; prefill?: string; contentType?: ContentType;
  sensitive?: boolean; serviceID?: string; secret?: string };
type InputLink = { url: string; label: string };
type Storage = { kind: "plain" } | { kind: "oneTime"; serviceID: string } | { kind: "secret"; key: string; serviceID: string };
type UserInputField = Pick<InputField, "name" | "label" | "prefill" | "contentType"> & { kind: FieldKind; storage: Storage };
export type StoredInput = { key: string; serviceID: string; destination?: string; displayName?: string; fields: Record<string, string> };

export type UserInput = { body: string; fields: InputField[]; link?: InputLink | null };

export async function userInputRequest(input: UserInput, ownerFor: (key: string) => Promise<string | undefined>, serviceIDFor: (id: string) => string) {
  if (!input.fields.length || input.fields.length > 6) throw new Error("Choose one to six form fields.");
  if (new Set(input.fields.map(field => field.name)).size !== input.fields.length) throw new Error("Form field names must be unique.");
  const fields = await Promise.all(input.fields.map(async (field): Promise<UserInputField> => {
    const { name, label, prefill, contentType } = field;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) || !label.trim()) throw new Error("Every field needs a valid name and label.");
    let storage: Storage = { kind: "plain" };
    if (field.secret !== undefined) {
      const key = field.secret;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) || key.startsWith("ox.")) throw new Error("Choose a valid secret key.");
      const owner = await ownerFor(key);
      const requested = field.serviceID === undefined ? undefined : serviceIDFor(field.serviceID);
      if (owner && requested && owner !== requested) throw new Error("The chosen secret belongs to another service.");
      const serviceID = owner ?? requested;
      if (!serviceID) throw new Error("A new secret needs the service allowed to read it.");
      storage = { kind: "secret", key, serviceID };
    } else if (field.sensitive) {
      if (!field.serviceID) throw new Error("A sensitive field needs the service allowed to read it.");
      storage = { kind: "oneTime", serviceID: serviceIDFor(field.serviceID) };
    }
    if (storage.kind === "plain" && (field.kind === "secure" || field.kind === "code" || contentType === "password" || contentType === "oneTimeCode")) {
      throw new Error("Password and code fields require protected storage and a service.");
    }
    return { name, label, prefill, contentType, kind: field.kind ?? (storage.kind === "plain" ? "text" : "secure"), storage };
  }));

  const secrets = new Map<string, { serviceID: string; names: string[] }>();
  for (const { name, storage } of fields) if (storage.kind === "secret") {
    const group = secrets.get(storage.key) ?? { serviceID: storage.serviceID, names: [] };
    if (group.serviceID !== storage.serviceID) throw new Error("Fields in the same secret need the same owning service.");
    group.names.push(name);
    secrets.set(storage.key, group);
  }
  for (const { names } of secrets.values()) {
    if (!(names.length === 1 && ["token", "apiKey"].includes(names[0]!) || names.length === 2 && names.includes("username") && names.includes("password"))) {
      throw new Error("A secret needs token, apiKey, or username and password fields.");
    }
  }

  let link: InputLink | undefined;
  if (input.link) {
    const url = URL.parse(input.link.url);
    if (url?.protocol !== "https:" || !url.hostname || url.username || url.password || !input.link.label.trim()) throw new Error("Use a labeled HTTPS link.");
    link = { url: url.href, label: input.link.label };
  }
  return { body: input.body, fields, link, secrets };
}

export function userInputValues(fields: readonly { name: string }[], values: unknown) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("Complete every field.");
  const entries = new Map<string, string>();
  for (const field of fields) {
    const value = Object.hasOwn(values, field.name) ? (values as Record<string, unknown>)[field.name] : undefined;
    if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) throw new Error("Every field needs a value on one line.");
    if (Buffer.byteLength(value) > 16_384) throw new Error("A form entry exceeds the supported size.");
    entries.set(field.name, value);
  }
  return entries;
}

export async function resolveUserInput(request: Awaited<ReturnType<typeof userInputRequest>>, values: unknown, scope: string,
  inputs: SecretInputs, saveSecrets: (secrets: StoredInput[]) => Promise<void>, check: () => void, destinationFor?: (serviceID: string) => string) {
  const entries = userInputValues(request.fields, values);
  const groups = [...request.secrets].map(([key, { serviceID, names }]) => ({ key, serviceID, ...(destinationFor ? { destination: destinationFor(serviceID) } : {}),
    fields: Object.fromEntries(names.map(name => [name, entries.get(name)!])) }));
  if (groups.some(group => Buffer.byteLength(JSON.stringify(group.fields)) > 16_384)) throw new Error("A secret exceeds the supported size.");
  check();
  if (groups.length) await saveSecrets(groups);
  check();
  return Object.fromEntries(request.fields.map(({ name, storage }): [string, string | SecretInputReference] => {
    const value = entries.get(name)!;
    if (storage.kind === "plain") return [name, value];
    if (storage.kind === "oneTime") return [name, inputs.add(value, storage.serviceID, scope, destinationFor?.(storage.serviceID))];
    return [name, { $secret: storage.key, field: name }];
  }));
}
