import { validateAgainstSchema, type JSONSchema } from "@openox/protocol/manifest";
import { mimeExtension } from "../../Durable/DurableMessageCodec";

const maximumBytes = 2 * 1024 * 1024;
const maximumFiles = 4;
type Fields = Record<string, unknown>;
type FileContent = { data: Buffer; mimeType: string; filename?: string };

export type RemoteMCPFile = { data: Uint8Array; name: string };
export type RemoteMCPFileTransfer = { read(path: string): Promise<Uint8Array>; receive(files: RemoteMCPFile[]): Promise<void> };

export const noFileTransfer: RemoteMCPFileTransfer = {
  read: async () => { throw new Error("The MCP server can't be used this way: this caller cannot transfer local files."); },
  receive: async () => {},
};

const fieldsOf = (value: unknown): Fields | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const isBinary = (schema: Fields) => schema.type === "string" && schema.contentEncoding === "base64";

function inputSchema(schema: unknown): unknown {
  const source = fieldsOf(schema);
  if (!source) return schema;
  if (isBinary(source)) {
    return {
      description: "Explicit binary transfer: supply {path: \"artifacts/photo.png\"} to read an authorized Profile file or granted folder file and send its bytes to this MCP server. Never print or construct base64 in model text. At most four files and 2 MiB combined per call. " + (typeof source.description === "string" ? source.description : ""),
      anyOf: [source, { type: "object", properties: { path: { type: "string", minLength: 1, maxLength: 4096 } }, required: ["path"], additionalProperties: false }],
    };
  }
  const result = { ...source };
  const properties = fieldsOf(source.properties);
  if (properties) result.properties = Object.fromEntries(Object.entries(properties).map(([key, child]) => [key, inputSchema(child)]));
  for (const key of ["items", "additionalProperties"]) if (fieldsOf(source[key])) result[key] = inputSchema(source[key]);
  for (const key of ["anyOf", "oneOf"]) if (Array.isArray(source[key])) result[key] = source[key].map(inputSchema);
  return result;
}

const matches = (schema: unknown, value: unknown) => validateAgainstSchema(schema as JSONSchema, value).ok;

function check(schema: unknown, value: unknown) {
  const validation = validateAgainstSchema(schema as JSONSchema, value);
  if (!validation.ok) throw new Error("Invalid action arguments. " + validation.errors.join(" "));
}

async function encoded(input: unknown, schema: unknown, readFile: RemoteMCPFileTransfer["read"]) {
  let count = 0;
  let bytes = 0;
  const encode = async (value: unknown, source: unknown, depth: number): Promise<unknown> => {
    if (depth >= 64) throw new Error("The file input is too deeply nested.");
    const fields = fieldsOf(source);
    if (!fields) return value;
    const children = fieldsOf(value);
    if (isBinary(fields) && children) {
      const { path } = children;
      if (Object.keys(children).length !== 1 || typeof path !== "string" || !path) throw new Error("Binary file references require only a path.");
      if (++count > maximumFiles) throw new Error("At most four file transfers are allowed per call.");
      const data = await readFile(path);
      bytes += data.byteLength;
      if (!data.byteLength || bytes > maximumBytes) throw new Error("The file transfers exceed the combined 2 MiB limit or contain an empty file.");
      return Buffer.from(data).toString("base64");
    }
    for (const key of ["anyOf", "oneOf"]) {
      const selected = Array.isArray(fields[key]) ? fields[key].find(variant => matches(inputSchema(variant), value)) : undefined;
      if (selected) return encode(value, selected, depth + 1);
    }
    if (children) {
      const properties = fieldsOf(fields.properties) ?? {};
      const result: Fields = { ...children };
      for (const [key, child] of Object.entries(children)) {
        const childSchema = Object.hasOwn(properties, key) ? properties[key] : fields.additionalProperties;
        if (fieldsOf(childSchema)) result[key] = await encode(child, childSchema, depth + 1);
      }
      return result;
    }
    if (Array.isArray(value) && fields.items) {
      const result: unknown[] = [];
      for (const child of value) result.push(await encode(child, fields.items, depth + 1));
      return result;
    }
    return value;
  };
  return encode(input, schema, 0);
}

function decoded(value: unknown, problem: string) {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error(problem);
  return Buffer.from(value, "base64");
}

function uriName(uri: unknown) {
  const name = typeof uri === "string" ? URL.parse(uri)?.pathname.split("/").findLast(Boolean) : undefined;
  try { return name && decodeURIComponent(name); } catch { return name; }
}

function fileContent(value: unknown): FileContent | undefined {
  const fields = fieldsOf(value);
  if (fields?.type === "image") {
    const invalid = "The MCP tool returned invalid image content.";
    if (typeof fields.mimeType !== "string" || !fields.mimeType.toLowerCase().startsWith("image/")) throw new Error(invalid);
    return { data: decoded(fields.data, invalid), mimeType: fields.mimeType };
  }
  const resource = fields?.type === "resource" ? fieldsOf(fields.resource) : undefined;
  if (!resource) return;
  const text = typeof resource.text === "string" ? resource.text : undefined;
  if ((text === undefined) === (typeof resource.blob !== "string")) throw new Error("The MCP tool returned invalid embedded resource content.");
  return { data: text === undefined ? decoded(resource.blob, "The MCP tool returned invalid embedded resource data.") : Buffer.from(text),
    mimeType: typeof resource.mimeType === "string" ? resource.mimeType : text === undefined ? "application/octet-stream" : "text/plain", filename: uriName(resource.uri) };
}

function resultFilename(value: unknown) {
  const fields = fieldsOf(value);
  const name = fields?.filename ?? fieldsOf(fields?.result)?.filename;
  return typeof name === "string" && name ? name : undefined;
}

export const RemoteMCPAttachments = {
  inputSchema,

  async arguments(input: unknown, schema: unknown, readFile: RemoteMCPFileTransfer["read"]) {
    check(inputSchema(schema), input);
    const wire = await encoded(input, schema, readFile);
    check(schema, wire);
    return wire as Fields;
  },

  result({ content, structuredContent }: { content?: unknown; structuredContent?: unknown }) {
    const blocks = Array.isArray(content) ? content : [];
    const found = blocks.map(fileContent);
    const contents = found.filter(file => file !== undefined);
    if (contents.length > maximumFiles || contents.reduce((sum, file) => sum + file.data.byteLength, 0) > maximumBytes) {
      throw new Error("The MCP tool's files exceed four attachments or 2 MiB combined.");
    }
    const single = contents.length === 1 ? resultFilename(structuredContent) : undefined;
    const names = new Map(contents.map((file, index) => [file, file.filename ?? single
      ?? (contents.length === 1 ? "FileItem" : `FileItem ${index + 1}`) + (mimeExtension(file.mimeType) ?? ".bin")]));
    const described = blocks.map((block, index) => {
      const file = found[index];
      return file ? { type: (block as Fields).type, filename: names.get(file), mimeType: file.mimeType, bytes: file.data.byteLength } : block;
    });
    return { value: structuredContent ?? (Array.isArray(content) ? described : null), files: contents.map((file): RemoteMCPFile => ({ data: file.data, name: names.get(file)! })) };
  },
};
