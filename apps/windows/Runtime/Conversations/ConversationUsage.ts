import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ContextLayout } from "@openox/protocol/context-layout";
import type { ContextFill, ConversationUsage, UsageTally } from "../../Windows/Shared/contracts";
import type { JSONObject } from "../Durable/DurableRuntime";

type UsageEntry = { kind: string; model?: JSONObject[] };

const inputOf = (usage: Usage) => usage.input + usage.cacheRead + usage.cacheWrite;
const usageOf = (message: JSONObject) => message.role === "assistant" ? (message as unknown as AssistantMessage).usage as Usage | undefined : undefined;
const reported = (usage: Usage | undefined): usage is Usage => !!usage && (inputOf(usage) > 0 || usage.output > 0);
const empty = (): UsageTally => ({ calls: 0, unreported: 0, failed: 0, input: 0, cached: 0, cacheWrites: 0, output: 0, cost: 0, costed: 0 });

function add(tally: UsageTally, message: AssistantMessage) {
  tally.calls++;
  if (message.stopReason === "error" || message.stopReason === "aborted") tally.failed++;
  if (!reported(message.usage)) { tally.unreported++; return; }
  tally.input += inputOf(message.usage);
  tally.cached += message.usage.cacheRead;
  tally.cacheWrites += message.usage.cacheWrite;
  tally.output += message.usage.output;
  if (message.usage.cost?.total > 0) { tally.cost += message.usage.cost.total; tally.costed++; }
}

export function contextFill(entries: readonly UsageEntry[], limit: number | undefined): ContextFill | undefined {
  if (!limit) return;
  const used = entries.flatMap(entry => entry.model ?? []).map(usageOf).findLast(reported);
  return used && { used: inputOf(used), limit };
}

export function conversationUsage(entries: readonly UsageEntry[], fill: ContextFill | undefined, layout: ContextLayout, nameOf: (message: AssistantMessage) => string): ConversationUsage {
  const total = empty();
  const models = new Map<string, UsageTally>();
  for (const message of entries.filter(entry => !["pi.reset", "pi.compaction"].includes(entry.kind)).flatMap(entry => entry.model ?? [])) {
    if (message.role !== "assistant") continue;
    const answer = message as unknown as AssistantMessage;
    const name = nameOf(answer);
    const tally = models.get(name) ?? empty();
    models.set(name, tally);
    add(tally, answer);
    add(total, answer);
  }
  const estimate = layout.categories.reduce((sum, item) => sum + item.tokens, 0);
  const scale = (value: number) => fill && estimate ? Math.round(value * fill.used / estimate) : value;
  return { total, fill, summarized: entries.filter(entry => entry.kind === "pi.compaction").length,
    models: [...models].map(([name, tally]) => ({ name, tally })),
    layout: layout.categories.map(({ id, tokens, parts }) => ({ id, tokens: scale(tokens), parts: parts?.map(part => ({ label: part.label, tokens: scale(part.tokens) })) })) };
}
