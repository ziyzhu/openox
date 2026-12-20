import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import yauzl, { type Entry } from "yauzl";
import yazl from "yazl";
import { profilePath } from "../../Storage/StorageRoot";

const sourceBytes = 4_000_000;
const packageBytes = 4_500_000;
const maxFiles = 64;
const invalid = () => new Error("This isn't a valid Ox service package.");

async function boundedRead(path: string, max: number) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > max) throw new Error("This service package is too large or contains a non-file entry.");
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== stat.size) throw new Error("The service source changed while reading it.");
    return bytes.subarray(0, length);
  } finally { await file.close(); }
}

export function readPackageFiles(archive: Buffer, limits: { files: number; bytes: number }, invalid: () => Error) {
  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    yauzl.fromBuffer(archive, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) { reject(invalid()); return; }
      const entries = new Map<string, Buffer>();
      const keys = new Set<string>();
      let total = 0;
      const fail = () => { zip.close(); reject(invalid()); };
      zip.on("error", fail);
      zip.on("end", () => resolve(entries));
      zip.on("entry", (entry: Entry) => {
        const name = entry.fileName;
        const key = name.toLowerCase();
        total += entry.uncompressedSize;
        try {
          if (zip.entryCount > limits.files || name !== profilePath(name) || !name || keys.has(key) ||
            ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000 || total > limits.bytes) throw invalid();
        } catch { fail(); return; }
        keys.add(key);
        zip.openReadStream(entry, (error, stream) => {
          if (error || !stream) { fail(); return; }
          const chunks: Buffer[] = [];
          stream.on("data", chunk => chunks.push(chunk));
          stream.once("error", fail);
          stream.once("end", () => {
            const bytes = Buffer.concat(chunks);
            if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) { fail(); return; }
            entries.set(name, bytes);
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

export async function readServicePackage(path: string) {
  const files = await readPackageFiles(await boundedRead(path, packageBytes), { files: maxFiles + 1, bytes: sourceBytes + 1000 }, invalid);
  const header = JSON.parse(files.get("package.json")?.toString() ?? "null") as { version?: number; kind?: string; domain?: string } | null;
  if (header?.version !== 1 || (header.kind !== "web" && header.kind !== "api") || typeof header.domain !== "string" ||
    !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(header.domain) || (header.kind === "web" && !header.domain.includes("."))) throw invalid();
  files.delete("package.json");
  const prefix = `services/${header.kind}/${header.domain}/`;
  let total = 0;
  const source = new Map<string, Buffer>();
  for (const [name, bytes] of files) {
    if (!name.startsWith(prefix)) throw invalid();
    total += bytes.length;
    if (total > sourceBytes) throw invalid();
    source.set(name.slice(prefix.length), bytes);
  }
  if (!source.has("service.json") || !source.has("actions.js")) throw invalid();
  return { id: `${header.kind}:${header.domain}`, files: source };
}

export async function readServiceFolder(folder: string) {
  const files = new Map<string, Buffer>();
  const keys = new Set<string>();
  let total = 0;
  async function collect(prefix = "") {
    for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const name = prefix ? prefix + "/" + entry.name : entry.name;
      const key = name.toLowerCase();
      if (name !== profilePath(name) || keys.has(key) || keys.size >= 256) throw invalid();
      keys.add(key);
      if (entry.isDirectory()) await collect(name);
      else {
        if (!entry.isFile() || files.size >= maxFiles) throw invalid();
        const bytes = await boundedRead(join(folder, name), sourceBytes - total);
        files.set(name, bytes);
        total += bytes.length;
      }
    }
  }
  await collect();
  if (!files.has("service.json")) throw new Error("Select a folder containing service.json.");
  return files;
}

export function serviceText(files: Map<string, Buffer>, name: "service.json" | "actions.js") {
  const bytes = files.get(name);
  if (!bytes) throw new Error(`The service source is missing ${name}.`);
  if (bytes.length > (name === "service.json" ? 512_000 : 1_000_000)) throw new Error(`${name} exceeds the Ox service file size limit.`);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(`${name} must be UTF-8.`); }
}

export async function encodeServicePackage(kind: "web" | "api", domain: string, files: Map<string, Buffer>) {
  const entries = new Map([["package.json", Buffer.from(JSON.stringify({ version: 1, kind, domain }))]
    , ...[...files].map(([name, data]): [string, Buffer] => [`services/${kind}/${domain}/${name}`, data])]);
  return encodePackageFiles(entries, packageBytes);
}

export async function encodePackageFiles(files: ReadonlyMap<string, Buffer>, maximumBytes: number) {
  const zip = new yazl.ZipFile();
  const chunks: Buffer[] = [];
  for (const [name, bytes] of files) zip.addBuffer(bytes, name, { compress: false });
  zip.end();
  for await (const chunk of zip.outputStream) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  const output = Buffer.concat(chunks);
  if (output.length > maximumBytes) throw new Error("This package is too large.");
  return output;
}
