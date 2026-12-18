import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxContentBlock, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { Message, ToolCall, TranscriptContext } from "@earendil-works/pi-ai";
import { Log } from "../../../../Diagnostics/Logging";

type Step =
  | { kind: "say"; text: string }
  | { kind: "think"; text: string }
  | { kind: "tool"; name: string; args: ToolCall["arguments"] }
  | { kind: "fail"; message: string }
  | { kind: "wait"; ms: number }
  | { kind: "cut" }
  | { kind: "stop" };
type TurnContext = { turn: number; messages: Message[] };
type Scenario = { name: string; respond(context: TurnContext): Step[] };

const say = (text: string): Step => ({ kind: "say", text });
const stop: Step = { kind: "stop" };

function firstText(message: Message) {
  const content = message.content;
  if (typeof content === "string") return content;
  for (const block of content) if (block.type === "text") return block.text;
  return "";
}

function intent(text: string) {
  const open = text.indexOf("<intent");
  const start = open < 0 ? -1 : text.indexOf(">", open);
  const close = start < 0 ? -1 : text.indexOf("</intent>", start);
  return (close < 0 ? text : text.slice(start + 1, close)).trim();
}

function section(context: TurnContext, key: string) {
  const updates = context.messages.flatMap(message => (message as { role: string }).role === "system" ? [String((message as { content?: unknown }).content ?? "")] : []);
  for (const text of updates.reverse()) {
    const open = text.lastIndexOf(`<${key}>\n`);
    const close = open < 0 ? -1 : text.indexOf(`\n</${key}>`, open);
    if (close >= 0) return text.slice(open + key.length + 3, close);
  }
  return undefined;
}

const echo: Scenario = { name: "echo", respond: () => [say("(mock) Send `execute\\n<JavaScript>`, `reply\\n<text>` or `section\\n<name>`."), stop] };

function backgroundReview(text: string): Scenario {
  const output = /<background_output>\n([\s\S]*?)\n<\/background_output>/.exec(text)?.[1] ?? "";
  if (output.includes("SILENT")) return { name: "backgroundSilent", respond: () => [stop] };
  const status = text.includes(" succeeded.") ? "succeeded" : text.includes(" failed.") ? "failed" : "was interrupted";
  return { name: "backgroundReview", respond: () => [{ kind: "wait", ms: 2000 }, say(`(mock) Background execution ${status}: ${output}`), stop] };
}

function plan(messages: Message[]): { scenario: Scenario; turn: number } {
  let turn = 0;
  for (const message of [...messages].reverse()) {
    if (message.role === "assistant") { turn++; continue; }
    if (message.role !== "user") continue;
    const request = intent(firstText(message));
    if (request.startsWith("execute\n")) {
      const source = request.slice("execute\n".length);
      return { turn, scenario: { name: "execute", respond: context => context.turn === 0
        ? [{ kind: "tool", name: "execute", args: { purpose: "Run Mock scenario", source } }]
        : [say("(mock) Execution finished."), stop] } };
    }
    const background = /^background(?: (\d+))?\n/.exec(request);
    if (background) {
      const source = request.slice(background[0].length);
      const delay: Record<string, number> = background[1] ? { delayMs: Number(background[1]) } : {};
      return { turn, scenario: { name: "background", respond: context => context.turn === 0
        ? [{ kind: "tool", name: "execute", args: { purpose: "Run Mock background scenario", source, background: true, ...delay } }]
        : [say("(mock) Background execution scheduled."), stop] } };
    }
    if (request.startsWith("reply\n")) return { turn, scenario: { name: "reply", respond: () => [say(request.slice("reply\n".length)), stop] } };
    if (request.startsWith("think\n")) {
      const [thought = "", answer = "Done."] = request.slice("think\n".length).split("\n---\n");
      return { turn, scenario: { name: "think", respond: () => [{ kind: "think", text: thought }, say(answer), stop] } };
    }
    if (request.startsWith("fail\n")) return { turn, scenario: { name: "fail", respond: () => [say("Partial answer."), { kind: "fail", message: request.slice("fail\n".length) }] } };
    if (request.startsWith("cut\n")) return { turn, scenario: { name: "cut", respond: () => [say(request.slice("cut\n".length)), { kind: "cut" }] } };
    if (request.startsWith("section\n")) {
      const key = request.slice("section\n".length);
      return { turn, scenario: { name: "section", respond: context => [say(section(context, key) ?? `(mock) No ${key} section.`), stop] } };
    }
    if (request.startsWith("[system] Background execution ")) return { turn, scenario: backgroundReview(request) };
    if (request.startsWith("[system]")) continue;
    return { turn, scenario: echo };
  }
  return { turn: 0, scenario: echo };
}

async function reply(context: TranscriptContext) {
  const messages = context.messages as Message[];
  const { scenario, turn } = plan(messages);
  const steps = scenario.respond({ turn, messages });
  Log.agent.info(`MockLLMClient scenario=${scenario.name} turn=${turn} steps=${steps.length}`);
  const content: FauxContentBlock[] = [];
  let toolSequence = 0;
  for (const step of steps) {
    switch (step.kind) {
      case "wait": await new Promise(resolve => setTimeout(resolve, step.ms)); break;
      case "say": content.push({ type: "text", text: step.text }); break;
      case "think": content.push({ type: "thinking", thinking: step.text }); break;
      case "tool": content.push(fauxToolCall(step.name, step.args, { id: `mock-${++toolSequence}` })); break;
      case "fail": return fauxAssistantMessage(content, { stopReason: "error", errorMessage: step.message });
      case "cut": return fauxAssistantMessage(content, { stopReason: "length" });
      case "stop": return fauxAssistantMessage(content, { stopReason: "stop" });
    }
  }
  return toolSequence ? fauxAssistantMessage(content, { stopReason: "toolUse" })
    : fauxAssistantMessage(content, { stopReason: "error", errorMessage: "mock scenario ended without a stop reason" });
}

export const MockLLMClient = {
  id: "mock",
  provider() {
    const handle = fauxProvider({ provider: MockLLMClient.id, api: "mock", tokensPerSecond: 400, models: [
      { id: "mock", name: "Mock", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 8192 },
      { id: "mock-small-context", name: "Mock Small Context", input: ["text", "image"], contextWindow: 60_000, maxTokens: 4096 },
      { id: "mock-text-only", name: "Mock Text Only", contextWindow: 1_000_000, maxTokens: 8192 },
    ] });
    const respond: FauxResponseFactory = context => {
      handle.appendResponses([respond]);
      return reply(context);
    };
    handle.setResponses([respond]);
    return { ...handle.provider, name: "Mock" };
  },
};
