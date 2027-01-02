import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guidanceText } from "@openox/agent";
import { Log } from "../../Diagnostics/Logging";
import { fileBytes, newID } from "../Storage/StorageRoot";

const uuidName = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\.txt$/i;

export const JavaScriptOutputLimits = {
  maxOutputTokens: 10_000,
  charactersPerToken: 4,

  tokens(characters: number) {
    return Math.floor((characters + this.charactersPerToken - 1) / this.charactersPerToken);
  },

  excerpt(text: string) {
    const budget = this.maxOutputTokens * this.charactersPerToken;
    if (text.length <= budget) return undefined;
    return { head: text.slice(0, Math.floor(budget / 2)), tail: text.slice(text.length - (budget - Math.floor(budget / 2))) };
  },
};

export class JavaScriptOutputStore {
  private readonly directory = join(tmpdir(), `ox-output-${newID()}`);
  private saved: { name: string; bytes: number }[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  save(text: string) {
    return this.serialized(async () => {
      const data = Buffer.from(text, "utf8");
      if (data.byteLength > fileBytes) throw new Error(guidanceText("output.cacheExceeded"));
      while (this.saved.reduce((sum, item) => sum + item.bytes, 0) + data.byteLength > fileBytes && this.saved.length) {
        const oldest = this.saved.shift()!;
        await rm(join(this.directory, oldest.name), { force: true });
        Log.session.info(`output.evict name=${oldest.name} bytes=${oldest.bytes} incomingBytes=${data.byteLength}`);
      }
      await mkdir(this.directory, { recursive: true });
      const name = newID() + ".txt";
      await writeFile(join(this.directory, name), data);
      this.saved.push({ name, bytes: data.byteLength });
      return "/tmp/" + name;
    });
  }

  async operation(operation: string, path: string): Promise<unknown> {
    const parts = path.split("/").filter(Boolean);
    if (parts[0] !== "tmp" || parts.length > 2) throw new Error(`Invalid Profile file path: ${path}`);
    const name = parts[1];
    if (name !== undefined && !uuidName.test(name)) throw new Error(`Invalid Profile file path: ${path}`);
    const file = name === undefined ? undefined : join(this.directory, name);
    const size = file === undefined ? 0 : await stat(file).then(info => info.size, () => undefined);
    if (name !== undefined && size === undefined) {
      Log.session.info(`output.expired name=${name} operation=${operation}`);
      throw new Error(guidanceText("output.expired"));
    }
    const info = (item: string, bytes: number) => ({ path: "tmp/" + item, name: item, kind: "file", size: bytes, mtimeMs: 0 });
    switch (operation) {
      case "info":
        return name === undefined ? { path: "tmp", name: "tmp", kind: "directory", size: 0, mtimeMs: 0 } : info(name, size!);
      case "list": {
        if (name !== undefined) throw new Error(`Not a directory: ${path}`);
        const names = await readdir(this.directory).catch(() => [] as string[]);
        return Promise.all(names.sort().map(async item => info(item, (await stat(join(this.directory, item))).size)));
      }
      case "read":
        if (file === undefined) throw new Error(`Not a file: ${path}`);
        return { text: await readFile(file, "utf8"), truncated: false, unsupported: null };
      default:
        throw new Error(`This operation isn't supported for ${path}.`);
    }
  }

  async close() {
    await this.queue.catch(() => undefined);
    this.saved = [];
    await rm(this.directory, { recursive: true, force: true });
  }

  private serialized<T>(body: () => Promise<T>) {
    const next = this.queue.then(body, body);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
