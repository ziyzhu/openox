import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { contextLayout } from "@openox/protocol/context-layout";

export const BRIDGE_ENVIRONMENT = "OX_AGENT_BRIDGE";
export const ORIGIN_ENVIRONMENT = "OX_AGENT_ORIGIN";
export const ORIGIN_ENTRY = "ox.origin";
export const OX_UNAVAILABLE = "Ox is unavailable";

const SOURCE = String.raw`
const bridge = process.env.OX_AGENT_BRIDGE;
const origin = process.env.OX_AGENT_ORIGIN;
const unavailable = "Ox is unavailable";

export default async function oxExtension(pi) {
  if (!bridge) return;
  const registered = new Map();
  let applied = [];

  async function sync(activate = false) {
    const response = await fetch(bridge + "/context");
    if (!response.ok) throw new Error("Ox context request failed with status " + response.status);
    const context = await response.json();
    for (const tool of context.tools) register(tool);
    if (activate) {
      const previous = pi.getActiveTools();
      const offered = new Set(context.tools.map(tool => tool.name));
      const next = [...new Set([...previous.filter(name => !registered.has(name) || offered.has(name)), ...offered])];
      if (next.length !== previous.length || next.some((name, index) => name !== previous[index])) pi.setActiveTools(next);
    }
    return context;
  }

  function register(tool) {
    const signature = JSON.stringify(tool);
    if (registered.get(tool.name) === signature) return;
    registered.set(tool.name, signature);
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: (toolCallId, args, signal, onUpdate) => callProfile(tool.name, toolCallId, args, signal, onUpdate),
    });
  }

  await sync();

  pi.on("context_with_system", (event) => {
    let layout;
    try { layout = contextLayout(event.messages); } catch { return; }
    fetch(bridge + "/context/layout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(layout) }).catch(() => {});
  });

  if (origin) pi.on("session_start", () => pi.appendEntry(${JSON.stringify(ORIGIN_ENTRY)}, { origin }));

  pi.on("before_agent_start", async (event) => {
    const { sections } = await sync(true);
    const options = event.systemPromptOptions;
    options.sections = options.sections || {};
    for (const key of applied) if (!Object.hasOwn(sections, key)) delete options.sections[key];
    for (const [key, text] of Object.entries(sections)) options.sections[key] = text;
    applied = Object.keys(sections);
  });
}

async function callProfile(name, toolCallId, args, signal, onUpdate) {
  let response;
  try {
    response = await fetch(bridge + "/tools/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toolCallId, name, args }),
      signal,
    });
  } catch (error) {
    if (signal && signal.aborted) throw error;
    throw new Error(unavailable);
  }
  if (!response.ok || !response.body) throw new Error((await response.text().catch(() => "")) || unavailable);
  const reader = response.body.getReader();
  const aborted = new Promise((_, reject) => {
    if (!signal) return;
    const fail = () => {
      reader.cancel().catch(() => {});
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
  aborted.catch(() => {});
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value: chunk, done } = await Promise.race([reader.read(), aborted]);
    if (done) break;
    buffer += decoder.decode(chunk, { stream: true });
    for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
      const record = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (record.type === "progress" && onUpdate) onUpdate({ content: [{ type: "text", text: record.message }], details: undefined });
      if (record.type === "result") return { content: record.content, details: undefined, isError: record.isError === true };
    }
  }
  throw new Error(unavailable);
}
`;

export async function writePiExtension(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  const path = join(directory, "ox-pi-extension.js");
  await writeFile(path, `${SOURCE.trimStart()}\nconst contextLayout = ${contextLayout.toString()};\n`);
  return path;
}
