export type ContextLayoutCategory = "system" | "tools" | "user" | "assistant" | "thinking" | "toolResults" | "attachments" | "summary";
export type ContextLayoutPart = { label: string; tokens: number };
export type ContextLayout = { categories: { id: ContextLayoutCategory; tokens: number; parts?: ContextLayoutPart[] }[] };

export function contextLayout(messages: readonly unknown[]): ContextLayout {
  const IMAGE_TOKENS = 1200;
  const PART_LIMIT = 8;
  const LABEL_KEYS = ["purpose", "path", "file_path", "url", "command", "query", "name"];
  const SUMMARY_PREFIX = "The conversation history before this point was compacted";
  const tokens = (chars: number) => Math.ceil(chars / 4);
  const record = (value: unknown): Record<string, any> => value && typeof value === "object" ? value as Record<string, any> : {};
  const blocks = (content: unknown): Record<string, any>[] => typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content.map(record) : [];
  const textChars = (content: unknown) => blocks(content).reduce((sum, block) => sum + (block.type === "text" && typeof block.text === "string" ? block.text.length : 0), 0);
  const images = (content: unknown) => blocks(content).filter(block => block.type === "image").length;

  const totals = new Map<ContextLayoutCategory, number>();
  const add = (id: ContextLayoutCategory, value: number) => { if (value > 0) totals.set(id, (totals.get(id) ?? 0) + value); };
  const sections = new Map<string, number>();
  const tools = new Map<string, number>();
  const results: ContextLayoutPart[] = [];
  const calls = new Map<string, string>();
  let base = 0;

  for (const message of messages.map(record)) {
    switch (message.role) {
      case "system": {
        base = textChars(message.content) || base;
        for (const [name, text] of Object.entries(record(message.sections))) {
          if (typeof text === "string") sections.set(name, tokens(text.length));
          else sections.delete(name);
        }
        for (const tool of Array.isArray(message.toolsAdded) ? message.toolsAdded.map(record) : []) tools.set(String(tool.name), tokens(JSON.stringify(tool).length));
        for (const tool of Array.isArray(message.toolsRemoved) ? message.toolsRemoved.map(record) : []) tools.delete(String(tool.name));
        break;
      }
      case "user": {
        const chars = textChars(message.content);
        const summary = blocks(message.content).some(block => typeof block.text === "string" && block.text.startsWith(SUMMARY_PREFIX));
        add(summary ? "summary" : "user", tokens(chars));
        add("attachments", images(message.content) * IMAGE_TOKENS);
        break;
      }
      case "compactionSummary":
      case "branchSummary":
        add("summary", tokens(String(message.summary ?? "").length));
        break;
      case "assistant": {
        for (const block of blocks(message.content)) {
          if (block.type === "text") add("assistant", tokens(String(block.text ?? "").length));
          else if (block.type === "thinking") add("thinking", tokens(String(block.thinking ?? "").length));
          else if (block.type === "toolCall") {
            const args = record(block.arguments);
            const hint = LABEL_KEYS.map(key => args[key]).find(value => typeof value === "string" && value.length > 0) as string | undefined;
            const name = String(block.name ?? "tool");
            calls.set(String(block.id), hint ? `${name} · ${hint.length > 60 ? `${hint.slice(0, 59)}…` : hint}` : name);
            add("assistant", tokens(name.length + JSON.stringify(block.arguments ?? {}).length));
          }
        }
        break;
      }
      case "toolResult":
      case "custom":
      case "bashExecution": {
        if (message.excludeFromContext === true) break;
        const chars = message.role === "bashExecution" ? String(message.command ?? "").length + String(message.output ?? "").length : textChars(message.content);
        const value = tokens(chars);
        add("toolResults", value);
        add("attachments", images(message.content) * IMAGE_TOKENS);
        const label = calls.get(String(message.toolCallId)) ?? String(message.toolName ?? message.customType ?? message.role);
        if (value > 0) results.push({ label, tokens: value });
        break;
      }
    }
  }

  const ranked = (parts: ContextLayoutPart[]) => parts.filter(part => part.tokens > 0).sort((a, b) => b.tokens - a.tokens).slice(0, PART_LIMIT);
  const named = (entries: Iterable<[string, number]>) => [...entries].map(([label, value]) => ({ label, tokens: value }));
  const system = ranked(named([["base", tokens(base)], ...sections]));
  const systemTokens = tokens(base) + [...sections.values()].reduce((sum, value) => sum + value, 0);
  const toolTokens = [...tools.values()].reduce((sum, value) => sum + value, 0);
  const order: ContextLayoutCategory[] = ["system", "tools", "user", "assistant", "thinking", "toolResults", "attachments", "summary"];
  const categories: ContextLayout["categories"] = [];
  for (const id of order) {
    const value = id === "system" ? systemTokens : id === "tools" ? toolTokens : totals.get(id) ?? 0;
    if (value <= 0) continue;
    const parts = id === "system" ? system : id === "tools" ? ranked(named(tools)) : id === "toolResults" ? ranked(results) : undefined;
    categories.push(parts && parts.length > 1 ? { id, tokens: value, parts } : { id, tokens: value });
  }
  return { categories };
}
