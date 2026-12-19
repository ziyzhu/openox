import type { JSONObject } from "../../Durable/DurableRuntime";

export type RemoteAgentProgress = { kind: "running" } | { kind: "settled"; aborted: boolean };

export type RemoteAgentChange = { live?: JSONObject; finished?: JSONObject; progress: RemoteAgentProgress };

const running: RemoteAgentProgress = { kind: "running" };
const text = (value: unknown) => typeof value === "string" ? value : undefined;
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as JSONObject : undefined;

export class RemoteAgentEvents {
  lastAssistant?: JSONObject;
  private stream?: JSONObject;

  receive(event: JSONObject): RemoteAgentChange {
    switch (text(event.type)) {
      case "turn_start":
        this.stream = undefined;
        return { progress: running };
      case "message_start": {
        const message = object(event.message);
        if (message?.role !== "assistant") return { progress: running };
        this.stream = message;
        return { live: message, progress: running };
      }
      case "message_update": {
        const change = object(event.assistantMessageEvent) ?? {};
        const partial = object(change.partial) ?? object(event.message);
        if (partial) this.stream = partial;
        else if (this.stream) this.stream = RemoteAgentEvents.applyDelta(this.stream, change);
        return this.stream ? { live: this.stream, progress: running } : { progress: running };
      }
      case "message_end": {
        const message = object(event.message);
        if (!message || !["assistant", "toolResult"].includes(String(message.role))) return { progress: running };
        if (message.role === "assistant") {
          this.lastAssistant = message;
          this.stream = undefined;
        }
        return { finished: RemoteAgentEvents.portable(message), progress: running };
      }
      case "agent_settled":
        return { progress: { kind: "settled", aborted: event.aborted === true } };
      default:
        return { progress: running };
    }
  }

  private static applyDelta(message: JSONObject, change: JSONObject): JSONObject {
    const index = change.contentIndex;
    const delta = change.delta;
    if (typeof index !== "number" || typeof delta !== "string" || !Array.isArray(message.content)) return message;
    const field = change.type === "thinking_delta" ? "thinking" : change.type === "text_delta" ? "text" : undefined;
    if (!field) return message;
    const content = [...message.content as JSONObject[]];
    const block = content[index] ?? { type: field };
    content[index] = { ...block, [field]: String(block[field] ?? "") + delta };
    return { ...message, content };
  }

  static portable(message: JSONObject): JSONObject {
    const { details: _details, ...fields } = message;
    if (!Array.isArray(fields.content)) return fields;
    const content = (fields.content as JSONObject[]).flatMap((block): JSONObject[] => {
      switch (block.type) {
        case "text": case "thinking": case "toolCall": return [block];
        case "image": return [{ type: "text", text: "[image]" }];
        default: return [];
      }
    });
    return { ...fields, content };
  }
}
