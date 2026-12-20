import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Log } from "../../Diagnostics/Logging";
import { encodeComponent, mcpFileCapabilities, mcpPage, nestedResource, readMCPResource, resourceComponents, serverSkillName,
  type MCPFileCapabilities, type MCPResourceEntry } from "../Services/MCP/RemoteMCPResources";

type Node = { kind: "directory" } | { kind: "file"; entry: MCPResourceEntry };
export type MCPFileSource = { domain: string; use<T>(operation: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> };

const maximumPages = 20;
const maximumEntries = 5_000;
const maximumDepth = 8;

class ServiceFileError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

class ServiceTree {
  readonly nodes = new Map<string, Node>([["", { kind: "directory" }]]);
  readonly children = new Map<string, Set<string>>();
  truncated = false;

  insert(components: string[], node: Node) {
    for (let index = 0; index < components.length - 1; index++) {
      this.link(components.slice(0, index), components[index]!);
      const path = components.slice(0, index + 1);
      const existing = this.nodes.get(path.join("/"));
      this.nodes.set(path.join("/"), { kind: "directory" });
      if (existing?.kind === "file") this.insert([...path, nestedResource], existing);
    }
    const path = components.join("/");
    if (this.nodes.get(path)?.kind === "directory") {
      if (node.kind === "file") this.insert([...components, nestedResource], node);
      return;
    }
    this.link(components.slice(0, -1), components.at(-1)!);
    this.nodes.set(path, node);
  }

  private link(parent: string[], child: string) {
    const key = parent.join("/");
    const siblings = this.children.get(key) ?? new Set();
    siblings.add(child);
    this.children.set(key, siblings);
  }
}

const info = (path: string, node: Node) => ({ path, name: path.split("/").at(-1)!, kind: node.kind,
  size: node.kind === "directory" ? 0 : node.entry.size ?? null, mtimeMs: 0, cloud: null });
const string = (value: unknown) => typeof value === "string" ? value : undefined;

async function pages(client: Client, tree: ServiceTree, method: string, key: string, signal: AbortSignal | undefined,
  visit: (item: Record<string, unknown>) => Promise<void> | void, params?: Record<string, unknown>) {
  let cursor: string | undefined;
  let count = 0;
  for (let index = 0; index < maximumPages; index++) {
    const page = await mcpPage(client, method, key, cursor, signal, params);
    for (const item of page.items) await visit(item);
    count += page.items.length;
    cursor = page.next;
    if (!cursor || count >= maximumEntries) break;
  }
  if (cursor) tree.truncated = true;
}

async function directory(client: Client, tree: ServiceTree, uri: string, base: string, prefix: string[], signal: AbortSignal | undefined, depth = 0) {
  if (depth >= maximumDepth) { tree.truncated = true; return; }
  await pages(client, tree, "resources/directory/read", "resources", signal, async item => {
    const child = string(item.uri);
    if (!child?.startsWith(base) || child === base + "SKILL.md") return;
    const relative = child.slice(base.length).split("/").filter(Boolean).map(encodeComponent);
    if (!relative.length) return;
    if (item.mimeType === "inode/directory") {
      tree.insert([...prefix, ...relative], { kind: "directory" });
      await directory(client, tree, child, base, prefix, signal, depth + 1);
    } else tree.insert([...prefix, ...relative], { kind: "file", entry: { uri: child, mimeType: string(item.mimeType) } });
  }, { uri });
}

async function skill(client: Client, tree: ServiceTree, files: MCPFileCapabilities, item: Record<string, unknown>, wanted: string | undefined, signal: AbortSignal | undefined) {
  const uri = string(item.uri);
  const name = serverSkillName((item.frontmatter as Record<string, unknown> | undefined)?.name);
  if (!uri?.endsWith("/SKILL.md") || !name) return;
  const base = uri.slice(0, -"SKILL.md".length);
  tree.insert(["skills", name], { kind: "directory" });
  if (wanted !== undefined && wanted !== name) return;
  if (Array.isArray(item.resources)) {
    for (const file of item.resources as Record<string, unknown>[]) {
      const fileURI = string(file.uri);
      if (!fileURI?.startsWith(base)) continue;
      const relative = fileURI.slice(base.length).split("/").filter(Boolean).map(encodeComponent);
      if (relative.length) tree.insert(["skills", name, ...relative], { kind: "file", entry: { uri: fileURI, mimeType: string(file.mimeType),
        size: typeof file.size === "number" ? file.size : undefined, digest: string(file.digest) } });
    }
  } else if (item.resources === "dynamic") {
    tree.insert(["skills", name, "SKILL.md"], { kind: "file", entry: { uri } });
    if (files.skillDirectories && wanted === name) await directory(client, tree, base.slice(0, -1), base, ["skills", name], signal);
  } else throw new Error(`The MCP skill ${name} has no resource manifest.`);
}

async function build(client: Client, path: string[], signal: AbortSignal | undefined) {
  const files = mcpFileCapabilities(client);
  const tree = new ServiceTree();
  const [section, wanted] = path;
  if (files.resources && (!section || section === "resources")) {
    tree.insert(["resources"], { kind: "directory" });
    if (section) await pages(client, tree, "resources/list", "resources", signal, item => {
      const uri = string(item.uri);
      if (!uri) throw new Error("The MCP server returned an invalid response.");
      tree.insert(["resources", ...resourceComponents(uri)], { kind: "file", entry: { uri, mimeType: string(item.mimeType), size: typeof item.size === "number" ? item.size : undefined } });
    });
  }
  if (files.skills && (!section || section === "skills")) {
    tree.insert(["skills"], { kind: "directory" });
    if (section) await pages(client, tree, "skills/list", "skills", signal, item => skill(client, tree, files, item, wanted, signal));
  }
  if (tree.truncated) Log.service.info("ServiceFiles.list truncated");
  return tree;
}

export class ServiceFiles {
  constructor(private readonly sources: () => Promise<MCPFileSource[]>) {}

  async operation(operation: string, path: string, read: (data: Uint8Array, mimeType?: string) => unknown, signal?: AbortSignal) {
    try {
      if (!["info", "list", "read"].includes(operation)) throw new ServiceFileError("permission_denied", "Service files are read-only");
      if (path === "services") {
        if (operation === "read") throw new ServiceFileError("is_directory", "Cannot read a directory");
        if (operation === "info") return { value: info(path, { kind: "directory" }) };
        return { value: (await this.sources()).map(source => info("services/" + source.domain, { kind: "directory" })) };
      }
      const value = await this.locate(path, async (client, tree, relative, node) => {
        if (operation === "info") return info(path, node);
        if (operation === "read") {
          if (node.kind === "directory") throw new ServiceFileError("is_directory", "Cannot read a directory");
          const { data, mimeType } = await readMCPResource(client, node.entry, signal);
          return read(data, mimeType);
        }
        if (node.kind !== "directory") throw new ServiceFileError("not_directory", "Not a directory");
        return [...tree.children.get(relative) ?? []].sort().map(child =>
          info(path + "/" + child, tree.nodes.get(relative ? relative + "/" + child : child)!));
      }, signal);
      return { value };
    } catch (error) {
      if (error instanceof ServiceFileError) return { error: { code: error.code, message: error.message } };
      throw error;
    }
  }

  async read(path: string, signal?: AbortSignal) {
    return this.locate(path, (client, _tree, _relative, node) => {
      if (node.kind === "directory") throw new Error("Cannot read a directory");
      return readMCPResource(client, node.entry, signal);
    }, signal);
  }

  private async locate<T>(path: string, visit: (client: Client, tree: ServiceTree, relative: string, node: Node) => Promise<T> | T, signal?: AbortSignal) {
    const [, domain, ...parts] = path.split("/");
    const source = (await this.sources()).find(item => item.domain === domain);
    if (!source) throw new ServiceFileError("not_found", `Attach an MCP service that exposes resources or skills to browse services/${domain}/`);
    return source.use(async client => {
      const tree = await build(client, parts, signal);
      const relative = parts.join("/");
      const node = tree.nodes.get(relative);
      if (!node) throw new ServiceFileError("not_found", tree.truncated ? "Service file not found in the bounded listing" : "Service file not found");
      return visit(client, tree, relative, node);
    }, signal);
  }
}
