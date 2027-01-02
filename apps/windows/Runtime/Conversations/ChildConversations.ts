import { setTimeout as sleep } from "node:timers/promises";
import type { TurnState } from "@openox/agent";
import type { ModelChoice, Request, Thinking } from "../../Windows/Shared/contracts";
import type { Providers } from "../../Windows/Main/providers";
import { modelChoice } from "../ModelProviders/ProviderDefinition";
import { record } from "../Profile/ConversationPackage";
import type { Services } from "../Services/ServiceManager";
import type { Conversations } from "./ConversationManager";
import { errorType } from "../../Diagnostics/Logging";

export const childOperations = ["start", "send", "wait", "stop", "children"] as const;
export type ChildOperation = typeof childOperations[number];
export type ChildSelection = { provider: string; model: string; thinkingLevel?: string | null };
export type ChildStart = { prompt: string; title?: string; services?: string[]; agent?: string; folder?: string; model?: ChildSelection };

type Child = { key: string; id: string };
type ChildSnapshot = NonNullable<TurnState["children"]>[number];
type Check = () => void;
const maximumRunningChildren = 3;
const maximumMessageCharacters = 4_000;
const thinkingLevels: Thinking[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function attention(request?: Request): ChildSnapshot["blocked"] {
  if (!request) return;
  if (request.kind === "approval") return "approval";
  if (request.kind === "secret" || request.kind === "callback" || request.form?.services?.length) return "login";
  return "reply";
}

export class ChildConversations {
  readonly functionNames = childOperations.map(operation => `ox.conversation.${operation}`);
  private readonly starts = new Map<string, Promise<unknown>>();

  constructor(readonly conversations: Conversations, readonly providers: Providers,
    private readonly services: Services,
    readonly defaultModel: () => ModelChoice | undefined, private readonly pending: (key: string) => Request | undefined,
    private readonly checkCurrent: Check, private readonly log: (event: string, detail: object) => void) {}

  private async owned(parent: string, id: string) {
    this.checkCurrent();
    if (!id) throw new Error("Choose an ID from ox.conversation.children.");
    const [child] = await this.conversations.childrenOf(parent, id.toLowerCase());
    if (!child) throw new Error("This conversation does not own that child. Choose an ID from ox.conversation.children.");
    return child;
  }

  private async snapshot(child: Child): Promise<ChildSnapshot> {
    const { key, id } = child;
    const stored = await this.conversations.load(key, { limit: 20 });
    const blocked = attention(this.pending(key));
    const running = this.conversations.active.has(key);
    const recent = stored.entries.at(-1);
    const native = record(record(record(recent?.data).turn).agent).outcome;
    const ending = record(native);
    const last = recent?.model?.at(-1);
    const stopped = last?.stopReason === "aborted" || ending.type === "cancelled";
    const failure = last?.stopReason === "error" || ending.type === "failed";
    const state = blocked ? "needsUser" : running ? "running" : stopped ? "stopped" : failure ? "failed" : "idle";
    const error = state === "failed" ? (typeof last?.errorMessage === "string" ? last.errorMessage : typeof ending.message === "string" ? ending.message : "") : undefined;
    const updated = Math.max(Number(stored.metadata.updated) || 0, ...(recent?.model ?? []).map(message => Number(message.timestamp) || 0));
    const updatedAt = new Date(Number.isFinite(updated) && updated <= 8.64e15 ? updated : 0).toISOString();
    return { id, title: stored.presentation?.title || "New conversation", state, updatedAt,
      ...(blocked ? { blocked } : {}), ...(error ? { error: error.slice(0, 200) } : {}) };
  }

  async list(parent: string) {
    const rows = await this.conversations.childrenOf(parent);
    return Promise.all(rows.map(row => this.snapshot(row)));
  }

  async rows(parent: string) {
    this.checkCurrent();
    const rows = await this.conversations.childrenOf(parent);
    const children = await Promise.all(rows.map(async child => ({ key: child.key, ...await this.snapshot(child) })));
    this.checkCurrent();
    return children;
  }

  private async localSelection(selection?: ChildSelection) {
    const chosen = selection ? this.providers.models.getModel(selection.provider, selection.model) : undefined;
    if (selection && !chosen) throw new Error("Choose a model offered by the local provider.");
    const model = chosen ? modelChoice(chosen) : this.defaultModel();
    if (!model) throw new Error("Choose a default model in Settings before starting a child conversation.");
    if (!(await this.providers.list()).find(provider => provider.id === model.provider)?.configured) {
      throw new Error("Connect the selected provider before starting a child conversation.");
    }
    const levels = model.thinkingLevels ?? (model.reasoning ? thinkingLevels : ["off"]);
    const requested = selection?.thinkingLevel;
    if (typeof requested === "string" && !levels.includes(requested as Thinking)) throw new Error("This model does not support that thinking level.");
    const thinking = typeof requested === "string" ? requested as Thinking : requested === null && levels.includes("medium") ? "medium" : levels[0] ?? "off";
    return { model, thinking };
  }

  start(parent: string, options: ChildStart, check: Check) {
    const task = (this.starts.get(parent) ?? Promise.resolve()).catch(() => {}).then(() => this.launch(parent, options, check));
    this.starts.set(parent, task);
    return task.finally(() => { if (this.starts.get(parent) === task) this.starts.delete(parent); });
  }

  private async launch(parent: string, options: ChildStart, check: Check) {
    check();
    this.checkCurrent();
    if (parent.startsWith("temporary:") || !await this.conversations.visible(parent)) throw new Error("Delegation requires a saved parent conversation.");
    const { metadata } = await this.conversations.load(parent, { limit: 1 });
    if (metadata.parentConversationID != null) throw new Error("A child conversation cannot start another conversation.");
    const children = await this.list(parent);
    if (children.filter(child => child.state === "running" || child.state === "needsUser").length >= maximumRunningChildren) {
      throw new Error("At most three child conversations can run at once. Wait for a running child or stop one.");
    }
    const prompt = options.prompt.trim();
    if (!prompt) throw new Error("Enter a prompt for the child conversation.");
    const services = [...new Set((options.services ?? []).map(domain => this.services.resolveService(domain).view.id))];
    const title = options.title?.trim() || prompt.split("\n")[0]!.slice(0, 140);
    if (options.agent?.trim() || options.folder?.trim()) throw new Error("Remote Agents are not available on Windows. Omit agent and folder to run on this device.");
    let key: string;
    {
      const { model, thinking } = await this.localSelection(options.model);
      check();
      const child = await this.conversations.createChild(parent, title, services);
      key = child.id;
      let submitted = false;
      try {
        await this.conversations.send({ id: key, temporary: false, text: prompt, model, thinking, services, attachments: [] },
          async () => ({ files: [], content: [] }), undefined, { check, submitted: () => { submitted = true; } });
      } catch (error) {
        if (!submitted) await this.conversations.remove(key, true);
        throw error;
      }
    }
    await this.conversations.publish(key);
    const child = await this.snapshot({ key, id: this.conversations.wireID(key) });
    this.log("delegation.start", { parent, child: key, route: "local", services: services.length });
    return child;
  }

  private async sendTo(key: string, text: string, check: Check) {
    const value = await this.conversations.get(key);
    this.checkCurrent();
    check();
    const model = value.model ?? (await this.localSelection()).model;
    await this.conversations.send({ id: key, temporary: false, text, model, thinking: value.thinking, services: value.services, attachments: [] },
      async () => ({ files: [], content: [] }), undefined, { check, submitted: () => {} });
  }

  async send(parent: string, id: string, raw: string, check: Check) {
    const child = await this.owned(parent, id);
    const text = raw.trim();
    if (!text) throw new Error("Enter a follow-up message.");
    await this.sendTo(child.key, text, check);
    this.log("delegation.send", { parent, child: child.key, characters: text.length });
    return this.snapshot(child);
  }

  private async messages(key: string) {
    const value = await this.conversations.get(key);
    return value.messages.flatMap(({ id, role, text, time }) => id !== "stream" && (role === "user" || role === "assistant") && text.trim()
      ? [{ id, role, text: text.trim().slice(0, maximumMessageCharacters), at: new Date(time).toISOString() }] : []);
  }

  async wait(parent: string, id: string, timeoutSeconds = 120, signal?: AbortSignal) {
    const finish = Date.now() + Math.min(Math.max(timeoutSeconds, 1), 600) * 1000;
    let snapshot: ChildSnapshot;
    const child = await this.owned(parent, id);
    do {
      signal?.throwIfAborted();
      this.checkCurrent();
      if (!await this.conversations.visible(child.key)) throw new Error("The child conversation was deleted.");
      snapshot = await this.snapshot(child);
      if (snapshot.state !== "running") {
        const replies = [];
        for (const message of (await this.messages(child.key)).reverse()) {
          if (message.role === "user") break;
          replies.push(message.text);
        }
        const reply = replies.reverse().join("\n\n").slice(0, maximumMessageCharacters);
        await this.owned(parent, id);
        return { ...snapshot, ...(reply ? { reply } : {}) };
      }
      const remaining = finish - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(150, remaining), undefined, { signal });
    } while (true);
    await this.owned(parent, id);
    return snapshot;
  }

  private async stopOne(child: Child, check: Check) {
    check();
    return this.conversations.stop(child.key, check, false);
  }

  async stop(parent: string, id: string, check: Check) {
    const child = await this.owned(parent, id);
    const wasRunning = await this.stopOne(child, check);
    this.log("delegation.stop", { parent, child: child.key, wasRunning });
    return { id: child.id, wasRunning };
  }

  async stopChildren(parent: string) {
    const children = await this.conversations.childrenOf(parent);
    await Promise.all(children.map(async child => {
      try {
        if (await this.stopOne(child, this.checkCurrent)) this.log("delegation.cascade", { parent, child: child.key });
      } catch (error) {
        this.log("delegation.stop.failed", { parent, child: child.key, errorType: errorType(error) });
      }
    }));
  }
}
