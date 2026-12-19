import { isDeepStrictEqual } from "node:util";
import { guidanceText } from "@openox/agent";
import { contracts } from "../../../../packages/agent/src/functions/contracts";
import { OxFileSystem } from "../Files/OxFileSystem";
import { OxSkills } from "../Skills/OxSkills";
import { OxProviders } from "../ModelProviders/OxProviders";

type Schema = Record<string, unknown>;
type SearchDocument = { name: string; description: string; text: string; namespaceText: string };

const namespaceDescriptions: [string, string][] = ["conversation", "provider", "repository", "secret", "service", "user", "web", "fs", "output", "skill", "schedule", "vision"]
  .map(namespace => [namespace, guidanceText("namespace." + namespace)]);

const suspendingTimeout = new Set([
  "ox.web.search", "ox.service.invoke", "ox.service.create", "ox.service.update", "ox.service.delete",
  "ox.web.browser.waitForURL", "ox.web.browser.waitForEvent", "ox.web.browser.showPage",
  "ox.repository.resolve", "ox.repository.connect", "ox.repository.sync", "ox.repository.enable", "ox.repository.disconnect", "ox.repository.export",
  "ox.user.choose", "ox.user.input", "ox.conversation.setModel", "ox.conversation.delete", "ox.conversation.start", "ox.conversation.wait",
  "ox.secret.add", "ox.secret.delete",
]);

const fragments: Record<string, string> = { ...OxFileSystem.fragments, ...OxSkills.fragments, ...OxProviders.fragments };

function isObject(value: unknown): value is Schema {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function jsonString(value: unknown, fallback = "{}"): string {
  const sorted = (item: unknown): unknown => Array.isArray(item) ? item.map(sorted) : isObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sorted(item[key])])) : item;
  try { return JSON.stringify(sorted(value)) ?? fallback; } catch { return fallback; }
}

const oneLine = (text: string) => text.split(/\s+/u).filter(Boolean).join(" ");

function closeInputSchema(value: unknown) {
  if (!isObject(value) || !isObject(value.inputSchema) || value.inputSchema.type !== "object") return value;
  const input = value.inputSchema;
  const properties = { ...(isObject(input.properties) ? input.properties : {}), purpose: {
    type: "string", minLength: 1, maxLength: 80, description: "Short (<10 words) description shown to the user as the step label.",
  } };
  const required = ["purpose", ...(Array.isArray(input.required) ? input.required.filter(key => typeof key === "string" && key !== "purpose") : [])];
  return { ...value, inputSchema: { ...input, properties, required, additionalProperties: false } };
}

const catalogEntries: [string, Schema][] = Object.entries(contracts as Record<string, Schema>).map(([name, schema]) =>
  [name, (name.startsWith("ox.fs.") || name === "ox.provider.schema" ? schema : closeInputSchema(schema)) as Schema]);
const catalog = Object.fromEntries(catalogEntries);

function compactingProviderDefinition(value: unknown): unknown {
  if (isDeepStrictEqual(value, OxProviders.schema)) {
    return { type: "object", description: "Complete provider definition. Call ox.provider.schema() for its full JSON Schema before creating or editing a definition." };
  }
  if (Array.isArray(value)) return value.map(compactingProviderDefinition);
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compactingProviderDefinition(item)])) : value;
}

function compactDescription(schema: Schema) {
  if (typeof schema.description !== "string") return undefined;
  const line = oneLine(schema.description);
  const first = (markers: string[], inclusive: number) => {
    const found = markers.map(marker => line.indexOf(marker)).filter(index => index >= 0);
    return found.length ? Math.min(...found) + inclusive : undefined;
  };
  const usage = first([": `", ": await ", " before calling await ", " with `{"], 0);
  const summary = usage !== undefined ? line.slice(0, usage) : line.slice(0, first([". ", "? ", "! "], 1) ?? line.length);
  return /[.?!]$/.test(summary) ? summary : summary + ".";
}

function objectShape(input: Schema, depth: number): string {
  const required = new Set(Array.isArray(input.required) ? input.required : []);
  const keys = Object.entries(isObject(input.properties) ? input.properties : {}).sort(([a], [b]) => Number(b === "purpose") - Number(a === "purpose")).map(([key, property]) => {
    const values = isObject(property) && Array.isArray(property.enum) && property.enum.length <= 4 ? property.enum : undefined;
    const nested = depth === 0 && isObject(property) && isObject(property.properties) && Object.keys(property.properties).length <= 6 ? property : undefined;
    return key + (required.has(key) ? "" : "?") + (values ? ": " + values.map(value => JSON.stringify(value)).join("|") : nested ? ": " + objectShape(nested, 1) : "");
  });
  return `{ ${keys.join(", ")} }`;
}

function callShape(name: string, schema: Schema) {
  const input = schema.inputSchema;
  if (!isObject(input) || !isObject(input.properties) || !Object.keys(input.properties).length) return name + "()";
  return `${name}(${objectShape(input, 0)})`;
}

const summaries = catalogEntries.flatMap(([name, schema]) => {
  const description = compactDescription(schema);
  return description === undefined ? [] : [{ name, description, shape: callShape(name, schema) }];
}).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function appendSearchText(schema: unknown, text: string[]) {
  if (!isObject(schema)) return;
  if (typeof schema.description === "string") text.push(schema.description);
  if (isObject(schema.properties)) {
    for (const [name, property] of Object.entries(schema.properties)) {
      if (name === "purpose") continue;
      text.push(name);
      appendSearchText(property, text);
    }
  }
  if (schema.items !== undefined) appendSearchText(schema.items, text);
  if (schema.additionalProperties !== undefined) appendSearchText(schema.additionalProperties, text);
  for (const key of ["anyOf", "allOf", "oneOf"]) {
    for (const branch of Array.isArray(schema[key]) ? schema[key] : []) appendSearchText(branch, text);
  }
}

const searchIndex: SearchDocument[] = summaries.map(({ name, description }) => {
  const fields = catalog[name]!;
  const text = [typeof fields.description === "string" ? fields.description : description];
  if (fields.inputSchema !== undefined) appendSearchText(fields.inputSchema, text);
  const parts = name.split(".");
  const namespace = parts.slice(1, -1).join(".");
  const scope = namespaceDescriptions.find(([key]) => key === parts[1])?.[1] ?? "";
  return { name, description, text: text.join(" "), namespaceText: namespace + " " + scope };
});

function range(minimum: unknown, maximum: unknown) {
  return `${minimum === undefined ? "" : jsonString(minimum, "")}..${maximum === undefined ? "" : jsonString(maximum, "")}`;
}

function schemaConstraints(fields: Schema) {
  const constraints: string[] = [];
  if (fields.minLength !== undefined || fields.maxLength !== undefined) constraints.push("chars " + range(fields.minLength, fields.maxLength));
  if (fields.minItems !== undefined || fields.maxItems !== undefined) constraints.push("items " + range(fields.minItems, fields.maxItems));
  if (fields.minimum !== undefined || fields.maximum !== undefined) constraints.push(range(fields.minimum, fields.maximum));
  if (fields.uniqueItems === true) constraints.push("unique");
  return constraints;
}

function schemaSummary(fields: Schema) {
  let summary: string;
  if (Array.isArray(fields.enum)) summary = fields.enum.map(value => jsonString(value, "unknown")).join(" | ");
  else if (fields.const !== undefined) summary = jsonString(fields.const, "unknown");
  else if (Array.isArray(fields.type)) summary = fields.type.filter(type => typeof type === "string").join(" | ");
  else summary = typeof fields.type === "string" ? fields.type : fields.required === undefined ? "value" : "object";
  if (summary === "object" && fields.additionalProperties === false) summary = "exact object";
  if (fields.properties === undefined && Array.isArray(fields.required)) {
    summary += " requiring " + fields.required.filter(key => typeof key === "string").join(", ");
  }
  const constraints = schemaConstraints(fields);
  if (constraints.length) summary += ` [${constraints.join(", ")}]`;
  if (typeof fields.description === "string") {
    const compact = oneLine(fields.description);
    if (compact) summary += " — " + compact;
  }
  return summary;
}

function schemaLines(label: string, value: unknown, required: boolean, depth: number): string[] {
  const indentation = "  ".repeat(depth);
  if (!isObject(value)) return [`${indentation}${label}: ${jsonString(value, "unknown")}`];
  const lines = [`${indentation}${label}${required ? "" : "?"}: ${schemaSummary(value)}`];
  if (value.enum !== undefined || value.const !== undefined) return lines;
  for (const keyword of ["oneOf", "anyOf", "allOf"]) {
    const branches = value[keyword];
    if (Array.isArray(branches)) branches.forEach((branch, index) => lines.push(...schemaLines(`${keyword}[${index + 1}]`, branch, true, depth + 1)));
  }
  if (value.not !== undefined) lines.push(...schemaLines("not", value.not, true, depth + 1));
  if (isObject(value.properties)) {
    const properties = value.properties;
    const requiredKeys = Array.isArray(value.required) ? value.required.filter((key): key is string => typeof key === "string") : [];
    const requiredSet = new Set(requiredKeys);
    const keys = [...requiredKeys, ...Object.keys(properties).filter(key => !requiredSet.has(key)).sort()];
    for (const key of keys) {
      if (!Object.hasOwn(properties, key)) continue;
      lines.push(...schemaLines(key, properties[key], requiredSet.has(key), depth + 1));
    }
  }
  if (isObject(value.additionalProperties)) lines.push(...schemaLines("*", value.additionalProperties, true, depth + 1));
  if (isObject(value.items)) lines.push(...schemaLines("items", value.items, true, depth + 1));
  return lines;
}

function helpText(name: string, schema: Schema) {
  const sections = [name];
  if (typeof schema.description === "string") sections.push(oneLine(schema.description));
  if (schema.inputSchema !== undefined) sections.push(schemaLines("input", schema.inputSchema, true, 0).join("\n"));
  if (schema.outputSchema !== undefined) sections.push(schemaLines("output", schema.outputSchema, true, 0).join("\n"));
  return sections.join("\n\n");
}

function namespaceHelpText() {
  const namespaces = new Set(catalogEntries.flatMap(([name]) => {
    const parts = name.split(".");
    return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("."));
  }));
  return Object.fromEntries([...namespaces].map(namespace => {
    const describe = (filter: (name: string) => boolean) => catalogEntries.flatMap(([name, schema]) => {
      const description = compactDescription(schema);
      return filter(name) && description !== undefined ? [`${name} — ${description}`] : [];
    }).sort();
    const lines = namespace === "ox"
      ? [...describe(name => !name.slice(3).includes(".")), ...namespaceDescriptions.map(([key, text]) => `ox.${key} — ${text}`)]
      : describe(name => name.startsWith(namespace + "."));
    return [namespace, [namespace, ...lines].join("\n")];
  }));
}

function memberSource(name: string) {
  return fragments[name] ?? `(value) => __oxCall(${JSON.stringify(name)}, __oxOptions(value, ${JSON.stringify(name)}))`;
}

type Members = Map<string, Members | string>;

function membersSource(members: Members): string {
  return "{\n" + [...members].map(([key, value]) => `${JSON.stringify(key)}: ${typeof value === "string" ? memberSource(value) : membersSource(value)}`).join(",\n") + "\n}";
}

export const OxFunctionCatalog = {
  names: catalogEntries.map(([name]) => name),

  build: () => catalog,

  buildCompact: () => compactingProviderDefinition(catalog) as Record<string, unknown>,

  buildHelpText: () => Object.fromEntries(catalogEntries.map(([name, schema]) => [name, helpText(name, schema)])),

  buildNamespaceHelpText: namespaceHelpText,

  searchIndex,

  descriptions(excluding: ReadonlySet<string> = new Set()) {
    const namespaces = namespaceDescriptions.map(([key, text]) => `ox.${key} — ${text}`);
    const functions = summaries.filter(({ name }) => !excluding.has(name)).map(({ shape, description }) => `${shape} — ${description}`);
    return [...namespaces, "", ...functions].join("\n");
  },

  suspendsTimeout: (name: string) => suspendingTimeout.has(name) || name.startsWith("ox.provider."),

  oxSource() {
    const root: Members = new Map();
    for (const [name] of catalogEntries) {
      const path = name.split(".").slice(1);
      const leaf = path.pop()!;
      let scope = root;
      for (const part of path) {
        const next = scope.get(part);
        const child = next instanceof Map ? next : new Map<string, Members | string>();
        scope.set(part, child);
        scope = child;
      }
      scope.set(leaf, name);
    }
    return OxFileSystem.textPageJS + "\nconst ox = " + membersSource(root) + ";";
  },
};
