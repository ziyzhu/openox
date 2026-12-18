import type { OxFunctionHandler, OxFunctionHost } from "../../VM/OxFunctionBridge";
import { OxFunctionError } from "../../VM/OxFunctionError";
import type { Thinking } from "../../../Windows/Shared/contracts";
import { childOperations, type ChildConversations, type ChildOperation, type ChildStart } from "../ChildConversations";

type ChildInput = Partial<ChildStart> & { purpose: string; id?: string; text?: string; timeoutSeconds?: number };

export function conversationFunctions(host: OxFunctionHost, children: ChildConversations): Record<string, OxFunctionHandler> {
  const operation = (kind: ChildOperation): OxFunctionHandler => async (options, call) => {
    const input = options as ChildInput;
    const parent = call.conversation;
    const check = () => call.signal.throwIfAborted();
    const { purpose, ...args } = input;
    await host.approveBuiltIn(`ox.conversation.${kind}`, call, purpose, args);
    check();
    const id = input.id ?? "";
    let result: unknown;
    switch (kind) {
      case "start": result = await children.start(parent, { ...input, prompt: input.prompt ?? "" }, check); break;
      case "send": result = await children.send(parent, id, input.text ?? "", check); break;
      case "wait": result = await children.wait(parent, id, input.timeoutSeconds, call.signal); break;
      case "stop": result = await children.stop(parent, id, check); break;
      case "children": result = { children: await children.list(parent) }; break;
    }
    check();
    return result;
  };
  const authentication = async (provider: string) => {
    const choice = (await children.providers.list()).find(item => item.id === provider);
    const status = await children.providers.status(provider).catch(() => "unavailable");
    return {
      method: choice?.auth === "oauth" ? "subscription" : status === "not-required" ? "none" : "apiKey",
      status: status === "authenticated" ? "ready" : status === "not-required" ? "notRequired" : status === "required" ? (choice?.auth === "oauth" ? "signedOut" : "missingCredential") : "unavailable",
      settingsPath: "Settings > Models",
    };
  };
  return {
    ...Object.fromEntries(childOperations.map(kind => [`ox.conversation.${kind}`, operation(kind)])),
    "ox.conversation.delete": async (options, call) => {
      const { conversations } = children;
      const id = String(options.id);
      const target = async () => {
        const key = conversations.keyForWireID(id);
        if (!key || !/^\d+$/.test(key) || key === call.conversation || !await conversations.visible(key)) {
          throw new OxFunctionError("not_found", "ox.conversation.delete: choose another existing conversation in the active Profile.", "Use an id from ox.conversation.search or ox.conversation.children.");
        }
        return key;
      };
      const { title } = await conversations.get(await target());
      await host.approveBuiltIn("ox.conversation.delete", call, String(options.purpose), { id, title, effect: "This removes the conversation from your history. This can't be undone." });
      call.signal.throwIfAborted();
      await conversations.remove(await target());
      return { id, deleted: true };
    },
    "ox.conversation.search": async (options, call) => {
      const { purpose, conversation: selected, after, before, ...filters } = options as Record<string, string>;
      const conversation = selected?.replace(/^conversations\//, "");
      await host.approveBuiltIn("ox.conversation.search", call, String(purpose), { query: filters.query, conversation });
      const time = (name: string, text?: string) => {
        const value = text ? Date.parse(text) : undefined;
        if (value !== undefined && Number.isNaN(value)) throw new OxFunctionError("invalid_arguments", `ox.conversation.search: ${name} must be an ISO 8601 time.`, "Use a time such as 2026-01-31T00:00:00Z.");
        return value;
      };
      const key = conversation && !/^\d+$/.test(conversation) ? children.conversations.keyForWireID(conversation) : conversation;
      if (conversation && (!key || !/^\d+$/.test(key) || !await children.conversations.visible(key))) {
        throw new OxFunctionError("not_found", `ox.conversation.search: ${conversation} is not a saved conversation in this Profile.`,
          "Use an id from ox.conversation.search or ox.conversation.children, or a number listed under conversations/.");
      }
      const found = await call.profile.command<{ results: ({ conversationID: number; title: string })[] }>({ action: "conversationSearch", ...filters,
        ...key ? { conversation: Number(key) } : {}, after: time("after", after), before: time("before", before) });
      return { results: found.results.map(({ conversationID, ...result }) => ({ id: children.conversations.wireID(String(conversationID)),
        path: "conversations/" + conversationID, ...result })) };
    },
    "ox.conversation.model": async (_options, call) => {
      const value = await children.conversations.get(call.conversation);
      const model = value.model ?? children.defaultModel();
      if (!model) throw new Error("No model is selected. Ask the user to choose one in the model picker at the bottom right of the message box.");
      const provider = (await children.providers.list()).find(item => item.id === model.provider);
      return { agent: null, agentDefault: false, authentication: await authentication(model.provider), change: null,
        model: { id: model.id, name: model.name }, provider: { id: model.provider, name: provider?.name ?? model.provider },
        supportsTools: true, thinkingLevel: model.reasoning ? value.thinking ?? "off" : null };
    },
    "ox.conversation.setModel": async (options, call) => {
      const selection = (options.selection ?? {}) as { provider?: string; model?: string; thinkingLevel?: string | null };
      const provider = (await children.providers.list()).find(item => item.id === selection.provider);
      const choice = provider?.models.find(item => item.id === selection.model);
      if (!provider || !choice) throw new Error("Unknown provider or model. Use IDs from ox.provider.list and ox.provider.get.");
      if (!provider.configured) throw new Error("Connect this provider in Settings > Models before switching to it.");
      const saved = await children.conversations.get(call.conversation);
      const pending = children.conversations.pendingModel(call.conversation);
      const current = pending ? { model: pending.model, thinking: pending.thinking } : saved;
      const levels: Thinking[] = choice.thinkingLevels ?? (choice.reasoning ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"] : ["off"]);
      const same = current.model?.provider === choice.provider && current.model.id === choice.id;
      const requested = selection.thinkingLevel === "none" ? "off" : selection.thinkingLevel;
      const kept = requested === undefined && same ? current.thinking : undefined;
      const thinking = (requested ?? kept ?? (levels.includes("medium") ? "medium" : levels[0])) as Thinking;
      if (!levels.includes(thinking)) throw new Error(`Thinking level must be one of: ${levels.join(", ")}`);
      const changed = !same || current.thinking !== thinking;
      const status = changed || pending ? await children.conversations.requestModel(call.conversation, choice, thinking) : "applied";
      return { status, selection: { provider: choice.provider, model: choice.id, thinkingLevel: thinking }, changed };
    },
    "ox.conversation.rename": async (options, call) => {
      const title = String(options.title ?? "").trim().slice(0, 50);
      if (!title) throw new Error("Give a title of 1 to 50 characters.");
      const current = await children.conversations.get(call.conversation);
      if (current.title === title) return { renamed: false, title };
      const saved = await children.conversations.change(call.conversation, { title });
      return { renamed: true, title: saved.title ?? title };
    },
  };
}
