import type { Conversations, RunResult } from "../Conversations/ConversationManager";
import { AppRegion } from "../../Platform/Models/AppRegion";
import type { Providers } from "../../Windows/Main/providers";
import { modelChoice } from "../ModelProviders/ProviderDefinition";
import type { Requests } from "../../Windows/Main/tools";
import type { Attachment, Calls, Conversation, ModelChoice } from "../../Windows/Shared/contracts";
import { RemoteAgentDirectory } from "../Agent/Connection/RemoteAgentDirectory";
import { remoteAgentBinding } from "../Agent/Connection/RemoteAgentBinding";
import { Log } from "../../Diagnostics/Logging";
import { LogFile } from "../../Diagnostics/LogFile";
import { LogQuery } from "../../Diagnostics/LogQuery";
import type { Services } from "../Services/ServiceManager";
import type { Skills } from "../Skills/Skills";
import { conversationClientCommands, stateName, statusName } from "./ConversationClientCommands";
import { conversationSnapshot, pendingPrompt } from "./ConversationSnapshot";
import { ProfileRPCError, reporting, type Handlers } from "./ProfileRPC";

function iso(ms: number | undefined) {
  if (ms !== undefined && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15) return new Date(ms).toISOString();
}

async function conversationRows(conversations: Conversations, requests: Requests, selected: string | undefined) {
  const rows: { id: string; title: string; model: string | null; agent?: { name: string; endpoint: string; conversationId?: string; model?: string }; createdAt: string; lastActivity: string | null; active: boolean;
    pinned: boolean; status: string; state: string; parentId?: string }[] = [];
  await conversations.list((value, metadata, lastMessageAt) => {
    const legacyTime = (time: unknown) => typeof time === "number" ? 978307200000 + time * 1000 : undefined;
    const lastActivity = iso(value.updated || legacyTime(metadata.lastActivity) || lastMessageAt) ?? null;
    const createdAt = iso(typeof metadata.createdAtMs === "number" ? metadata.createdAtMs : legacyTime(metadata.createdAt)) ?? lastActivity;
    const status = statusName(value, requests.pending(value.id));
    const binding = remoteAgentBinding(metadata);
    if (createdAt) rows.push({ id: conversations.wireID(value.id), title: value.title, model: value.model?.id ?? value.agent?.model?.id ?? null,
      ...binding ? { agent: { name: conversations.agents.displayName(binding.endpoint), endpoint: binding.endpoint, ...binding.conversationID ? { conversationId: binding.conversationID } : {},
        ...binding.model ? { model: binding.model.id } : {} } } : {},
      createdAt, lastActivity, active: value.id === selected,
      pinned: value.favorite, status, state: stateName(status), ...value.parent ? { parentId: conversations.wireID(value.parent) } : {} });
  });
  return { conversations: rows.sort((a, b) => (b.lastActivity ?? b.createdAt).localeCompare(a.lastActivity ?? a.createdAt)) };
}

async function respondToConversationPrompt(requests: Requests, conversationId: string, promptId: string, answer: string) {
  const request = requests.pending(conversationId, promptId);
  if (!request) throw new ProfileRPCError(-32000, "Pending prompt not found. Inspect the conversation before responding.");
  const pending = pendingPrompt(request);
  if (pending.requiresApp) throw new ProfileRPCError(-32000, "Respond to this request in the host app.");
  if (request.form) {
    let fields: unknown;
    try { fields = JSON.parse(answer); } catch { throw new ProfileRPCError(-32000, "Provide the form answer as a JSON object of its field names."); }
    await requests.submitForm(promptId, fields);
    return { conversationId, promptId };
  }
  if (!answer.trim() || answer.length > 2000 || (!pending.allowsCustomAnswer && !pending.options.includes(answer))) {
    throw new ProfileRPCError(-32000, "Provide one of the prompt options or an allowed custom answer.");
  }
  requests.answer(promptId, answer);
  return { conversationId, promptId };
}

async function observeConversationSend(requests: Requests, conversationId: string, run: Promise<RunResult>, signal: AbortSignal) {
  const attention = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const abort = () => aborted.resolve();
  signal.addEventListener("abort", abort, { once: true });
  const unsubscribe = requests.onPending(conversationId, attention.resolve);
  try {
    const result = await Promise.race([run, attention.promise.then(() => undefined), aborted.promise.then(() => undefined)]);
    signal.throwIfAborted();
    if (!result) return { conversationId, outcome: "needsAttention" };
    if (result.receipt.status === "unanswered") {
      return result.receipt.reason === "aborted" ? { conversationId, outcome: "cancelled" }
        : { conversationId, outcome: "failed", error: "The model did not finish the response. Check the host app for details." };
    }
    const turn = result.messages.slice(result.messages.findLastIndex(message => message.role === "user") + 1);
    const parts = turn.flatMap(message => message.role === "assistant" && Array.isArray(message.content)
      ? (message.content as { type?: string; text?: string }[]).flatMap(part => part.type === "text" && part.text?.trim() ? [part.text] : []) : []);
    const text = parts.join("\n\n");
    return text.trim() ? { conversationId, outcome: "completed", text } : { conversationId, outcome: "failed", error: "Ox finished without a text response." };
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", abort);
  }
}

export function conversationCommands(conversations: Conversations, providers: Providers, requests: Requests, services: Services, skills: Skills, desktop: {
  active: () => boolean;
  selected: () => string | undefined;
  selectedModel: () => ModelChoice | undefined;
  select: (id: string) => void;
  send: (input: Calls["send"][0], track: NonNullable<Parameters<Conversations["send"]>[3]>) => Promise<Conversation>;
  attach: (name: string, data: Uint8Array) => Promise<Attachment>;
  changed: (value: Conversation) => void;
  rerun: (id: string, entry: number, text: string) => Promise<Conversation>;
}): Handlers {
  const { active, selected, selectedModel, select, send, attach, changed, rerun } = desktop;
  const check = (signal: AbortSignal) => {
    if (signal.aborted || !active()) {
      throw new ProfileRPCError(-32001, "The Profile is no longer available.");
    }
  };
  const currentID = async (requested: unknown) => {
    if (typeof requested !== "string" || !requested.length) return selected();
    const key = conversations.keyForWireID(requested);
    if (!key) throw new ProfileRPCError(-32000, "Conversation unavailable in this Profile.");
    return key;
  };
  const requiredID = async (requested: unknown) => {
    const key = await currentID(requested);
    if (!key) throw new ProfileRPCError(-32000, "No active conversation. Create or open a conversation first.");
    return key;
  };
  const load = async (id: string) => {
    try { if (await conversations.visible(id)) return await conversations.get(id); }
    catch { throw new ProfileRPCError(-32000, "Conversation unavailable in this Profile."); }
    throw new ProfileRPCError(-32000, "Conversation unavailable in this Profile.");
  };
  const inspect = (value: Conversation) => conversationSnapshot(conversations, providers, requests, value);
  const loaded = async (conversationID: unknown, signal: AbortSignal) => {
    check(signal);
    const value = await load(await requiredID(conversationID));
    check(signal);
    return value;
  };
  return {
    ...reporting(conversationClientCommands(conversations, providers, requests, services, { loaded, check, changed, select, rerun })),
    ...reporting({
      "skills.list": async (_params, signal) => {
        check(signal);
        const { skills: found } = await skills.catalog();
        return { skills: found.filter(skill => skill.owner.id !== "system").map(skill => ({ name: skill.name, description: skill.description, services: skill.services })) };
      },
      "logs.list": async ({ limit, cursor, conversation, ...filters }, signal) => {
        check(signal);
        const key = typeof conversation === "string" ? conversations.keyForWireID(conversation) ?? conversation : undefined;
        const query = new LogQuery({ ...filters, conversation: key });
        const page = LogFile.shared.page(conversations.profile.folder, query, typeof limit === "number" ? limit : 2000, typeof cursor === "string" ? cursor : undefined);
        const wired = (id: string) => /^(?:temporary:)?\d+$/.test(id) ? conversations.wireID(id) : id;
        return { logs: page.entries.map(({ seq, ts, level, category, thread, loc, msg, launch, conversation: owner, turn, request }) => ({ seq, time: ts, level, category, thread,
          location: loc, message: msg, ...launch ? { launch } : {}, ...owner ? { conversation: wired(owner) } : {}, ...turn ? { turn } : {}, ...request ? { request } : {} })),
          ...page.nextCursor ? { nextCursor: page.nextCursor } : {}, hasMore: page.nextCursor !== undefined };
      },
    }),
    "providers.list": async (_params, signal) => {
      check(signal);
      const rows = (await providers.list()).map(provider => ({ id: provider.id, displayName: provider.name, regions: provider.regions ?? ["global"],
        supportsTools: true, reasoningPolicy: provider.models.some(model => model.reasoning) ? "optional" : "unavailable", credentialID: provider.id,
        models: provider.models.map(model => {
          const details = providers.require(model);
          return { id: model.id, providerModelID: model.id, displayName: model.name, maxTokens: details.maxTokens, maxContext: details.contextWindow,
            supportsTools: true, reasoning: model.reasoning, reasoningEfforts: model.reasoning ? model.thinkingLevels ?? ["low", "medium", "high"] : [],
            inputModalities: [...details.input].sort(), outputModalities: ["text"], wireProtocol: details.api };
        }) }));
      Log.agent.debug(`ProfileRPC.providers.list count=${rows.length}`);
      return { region: AppRegion.shared.region, providers: rows };
    },
    "conversations.list": (_params, signal) => {
      check(signal);
      return conversationRows(conversations, requests, selected());
    },
    "conversations.get": async ({ conversationId }, signal) => {
      check(signal);
      const id = await currentID(conversationId);
      return id ? inspect(await load(id)) : {};
    },
    "conversations.open": async ({ conversationId }, signal) => {
      check(signal);
      if (typeof conversationId !== "string" || !conversationId) throw new ProfileRPCError(-32602, "Provide a conversation ID.");
      const value = await load(await requiredID(conversationId));
      const result = await inspect(value);
      check(signal);
      select(value.id);
      return result;
    },
    "conversations.new": async ({ temporary, providerId, modelId, agentEndpoint }, signal) => {
      check(signal);
      if (agentEndpoint != null) {
        if (temporary === true) throw new ProfileRPCError(-32000, "remote agents do not run temporary conversations");
        const agent = typeof agentEndpoint === "string" ? conversations.agents.agent(RemoteAgentDirectory.endpoint(agentEndpoint) ?? "") ?? conversations.agents.agentNamed(agentEndpoint) : undefined;
        if (!agent) throw new ProfileRPCError(-32000, `unknown agent: ${String(agentEndpoint)}`);
        if ((providerId == null) !== (modelId == null)) throw new ProfileRPCError(-32602, "Provide both a provider ID and a model ID.");
        const created = await conversations.create(false, "New conversation", []);
        try {
          check(signal);
          const bound = await conversations.setAgent(created.id, { endpoint: agent.endpoint, ...typeof providerId === "string" && typeof modelId === "string" ? { model: { provider: providerId, id: modelId } } : {} });
          check(signal);
          select(created.id);
          return { conversationId: conversations.wireID(created.id), temporary: false, model: (bound.agent?.model?.provider ?? "") + ":" + (bound.agent?.model?.id ?? "") };
        } catch (error) {
          await conversations.remove(created.id);
          throw error;
        }
      }
      if ((providerId == null) !== (modelId == null)) throw new ProfileRPCError(-32602, "Provide both a provider ID and a model ID.");
      const defaultModel = selectedModel();
      const model = typeof providerId === "string" && typeof modelId === "string"
        ? providers.models.getModel(providerId, modelId)
        : defaultModel && providers.models.getModel(defaultModel.provider, defaultModel.id);
      if (!model) throw new ProfileRPCError(-32000, "Model unavailable. Choose a model in the host app or provide a registered model.");
      const value = await conversations.create(temporary === true, "New conversation", []);
      try {
        check(signal);
        await conversations.change(value.id, { model: modelChoice(model) });
        check(signal);
      } catch (error) {
        await conversations.remove(value.id);
        throw error;
      }
      select(value.id);
      return { conversationId: conversations.wireID(value.id), temporary: temporary === true, model: model.provider + ":" + model.id };
    },
    "conversations.send": async ({ conversationId, text, wait, attachments, skill }, signal) => {
      check(signal);
      const id = await requiredID(conversationId);
      const current = await load(id);
      check(signal);
      const files = attachments as { name: string; data: string }[] | null | undefined ?? [];
      const rich = files.length > 0 || typeof skill === "string";
      if (typeof text !== "string" || !text.trim() && !rich || text.length > 200000) throw new ProfileRPCError(-32602, "Provide a message of 1 to 200000 characters.");
      let submitted: Promise<RunResult> | undefined;
      const { skills: known } = typeof skill === "string" ? await skills.catalog() : { skills: [] };
      if (typeof skill === "string" && !known.some(({ name }) => name === skill)) throw new ProfileRPCError(-32000, `unknown skill: ${skill}`);
      const staged: Attachment[] = [];
      for (const file of files) staged.push(await attach(file.name, Buffer.from(file.data, "base64")));
      check(signal);
      const value = await send({ id, text, temporary: current.temporary === true, services: current.services, attachments: staged, ...typeof skill === "string" ? { skill } : {} }, {
        check: () => check(signal), submitted: submission => { submitted = submission; },
      });
      const wire = conversations.wireID(value.id);
      if (wait === false || rich) return { conversationId: wire, outcome: "queued" };
      if (!submitted) throw new Error("Missing durable conversation submission");
      const result = await observeConversationSend(requests, value.id, submitted, signal);
      return { ...result, conversationId: wire };
    },
    "conversations.respond": async ({ conversationId, promptId, answer }, signal) => {
      check(signal);
      if (typeof promptId !== "string" || typeof answer !== "string") throw new ProfileRPCError(-32602, "Provide a prompt ID and answer.");
      const key = await requiredID(conversationId);
      if (!await conversations.visible(key)) throw new ProfileRPCError(-32000, "Conversation unavailable in this Profile.");
      check(signal);
      const result = await respondToConversationPrompt(requests, key, promptId, answer);
      return { ...result, conversationId: conversations.wireID(key) };
    },
    "conversations.stop": async ({ conversationId }, signal) => {
      check(signal);
      const current = await load(await requiredID(conversationId));
      check(signal);
      const wasRunning = await conversations.stop(current.id, () => check(signal));
      return { conversationId: conversations.wireID(current.id), wasRunning };
    },
  };
}
