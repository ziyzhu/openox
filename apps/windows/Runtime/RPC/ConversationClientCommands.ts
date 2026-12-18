import type { Conversations } from "../Conversations/ConversationManager";
import type { Services } from "../Services/ServiceManager";
import type { Providers } from "../../Windows/Main/providers";
import type { Requests } from "../../Windows/Main/tools";
import type { Conversation, Request, UsageTally } from "../../Windows/Shared/contracts";
import { Log, errorText } from "../../Diagnostics/Logging";
import { decodeRemoteGitStatus } from "../Agent/Connection/RemoteAgentBinding";
import { blockID, pendingPrompt, transcriptBlocks, wireModel } from "./ConversationSnapshot";
import { ProfileRPCError, type Handlers } from "./ProfileRPC";

export const localAgentName = "This PC";

const awaited: Record<Request["kind"], string> = { approval: "approval", choice: "reply", form: "reply", secret: "reply", callback: "login", login: "login", handoff: "verification" };

export function statusName(value: Pick<Conversation, "running" | "unread" | "ending">, request?: Request, streaming = false) {
  if (request) return "awaiting." + awaited[request.kind];
  if (value.running) return streaming ? "streaming" : "thinking";
  return value.ending?.kind ?? (value.unread ? "unread" : "read");
}

export function stateName(status: string) {
  if (status.startsWith("awaiting")) return "awaiting";
  return status === "thinking" || status === "streaming" ? "running" : status;
}

function tallyRow({ calls, unreported, failed, input, cached, cacheWrites, output, cost, costed }: UsageTally) {
  return { calls, unreported, failed, input, cachedInput: cached, cacheWriteInput: cacheWrites, output,
    ...costed ? { cost: "estimated" } : {}, costTotal: cost, costedCalls: costed };
}

export function conversationClientCommands(conversations: Conversations, providers: Providers, requests: Requests, services: Services, client: {
  loaded: (conversationID: unknown, signal: AbortSignal) => Promise<Conversation>;
  check: (signal: AbortSignal) => void;
  changed: (value: Conversation) => void;
  select: (id: string) => void;
  rerun: (id: string, entry: number, text: string) => Promise<Conversation>;
}): Handlers {
  const { loaded, check, changed, select, rerun } = client;
  const refused = (message: string) => new ProfileRPCError(-32000, message);
  const command = (name: string, body: (value: Conversation, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) =>
    async (params: Record<string, unknown>, signal: AbortSignal) => {
      const value = await loaded(params.conversationId, signal);
      Log.agent.info(`ProfileRPC.${name} conversation=${value.id}`);
      try { return await body(value, params, signal); }
      catch (error) {
        Log.agent.warning(`ProfileRPC.${name} failed conversation=${value.id} error=${errorText(error)}`);
        throw error;
      }
    };
  const messageIndex = (value: Conversation, block: unknown) => {
    const id = conversations.wireID(value.id);
    return value.messages.findIndex(message => blockID(id, message.id) === String(block).toLowerCase());
  };
  return {
    "conversations.view": async ({ conversationId }, signal) => {
      const current = await loaded(conversationId, signal);
      const request = requests.pending(current.id);
      if (current.unread) {
        await conversations.markRead(current.id);
        changed({ ...current, unread: false });
      }
      const id = conversations.wireID(current.id);
      const streaming = current.messages.at(-1)?.id === "stream" && !!current.messages.at(-1)?.text;
      const parent = current.parent && await conversations.visible(current.parent) ? await conversations.get(current.parent) : undefined;
      const { ending } = current;
      const { agent } = current;
      const remoteModel = agent && { provider: agent.model?.provider ?? "", id: agent.model?.id ?? "", name: agent.modelName ?? agent.model?.id ?? agent.name,
        reasoning: agent.models.find(item => item.provider === agent.model?.provider && item.id === agent.model?.id)?.reasoning ?? false };
      return { data: { id, title: current.title, providerId: remoteModel?.provider ?? current.model?.provider ?? "", model: remoteModel ?? wireModel(providers, current), temporary: current.temporary === true,
        blocks: transcriptBlocks(id, current, request), isBusy: !!current.running || !!request, status: statusName({ ...current, unread: false }, request, streaming),
        ...request ? { pendingPrompt: pendingPrompt(request) } : {},
        ...ending ? { turnEnding: ending.kind === "failed" ? { kind: "failed", message: ending.message } : { kind: "stopped" } } : {},
        followIntents: current.running || request ? [] : current.follow ?? [],
        queued: (current.queued ?? []).map(({ id: queued, text, attachments }) => ({ id: queued, text, attachments: (attachments ?? []).map(({ name }) => name) })),
        services: current.services, ...current.parent ? { parentId: conversations.wireID(current.parent) } : {}, ...parent ? { parentTitle: parent.title } : {},
        ...current.fill ? { contextFill: current.fill } : {}, agentName: agent?.name ?? localAgentName,
        ...agent ? { repositories: agent.repositories, ...agent.cwd ? { workingDirectory: agent.cwd } : {} } : {} } };
    },
    "conversations.repositoryStatus": command("conversations.repositoryStatus", async (value, { root }) => {
      const status = decodeRemoteGitStatus(await conversations.remote.repositoryRequest(value.id, "status", String(root)));
      changed(await conversations.get(value.id));
      return status;
    }),
    "conversations.repositoryDiff": command("conversations.repositoryDiff", async (value, { root, path }) => {
      const diff = await conversations.remote.repositoryRequest(value.id, "diff", String(root), { path: String(path) }) as { diff?: unknown; binary?: unknown; truncated?: unknown } | null;
      if (typeof diff?.diff !== "string") throw refused("The agent returned an invalid diff");
      return { diff: diff.diff, binary: diff.binary === true, truncated: diff.truncated === true };
    }),
    "conversations.repositorySwitch": command("conversations.repositorySwitch", async (value, { root, branch }) => {
      const status = decodeRemoteGitStatus(await conversations.remote.repositoryRequest(value.id, "switch", String(root), { branch: String(branch) }));
      changed(await conversations.get(value.id));
      return status;
    }),
    "conversations.usage": command("conversations.usage", async value => {
      const usage = await conversations.usage(value.id);
      return { complete: true, agentName: value.agent?.name ?? localAgentName, total: tallyRow(usage.total), models: usage.models.map(({ name, tally }) => ({ model: name, tally: tallyRow(tally) })),
        compactions: usage.summarized, ...usage.fill ? { contextFill: usage.fill } : {},
        ...usage.layout.length ? { layout: usage.layout.map(({ id, tokens, parts }) => ({ id, tokens, ...parts ? { parts } : {} })) } : {} };
    }),
    "conversations.rename": command("conversations.rename", async (value, { title }) => {
      const name = String(title).trim();
      if (!name) throw refused("provide a title");
      changed(await conversations.change(value.id, { title: name }));
      return {};
    }),
    "conversations.pin": command("conversations.pin", async (value, { pinned }) => {
      if (value.favorite !== pinned) changed(await conversations.change(value.id, { favorite: pinned === true }));
      return {};
    }),
    "conversations.delete": command("conversations.delete", async (value, _params, signal) => {
      check(signal);
      await conversations.remove(value.id);
      return {};
    }),
    "conversations.branch": command("conversations.branch", async (value, { blockId }, signal) => {
      const index = messageIndex(value, blockId);
      const next = value.messages.findIndex((message, at) => at > index && message.role === "user");
      const entry = index < 0 || value.running ? undefined : value.messages.slice(0, next < 0 ? undefined : next).findLast(message => message.parentEntry !== undefined)?.parentEntry;
      if (entry === undefined) throw refused(`cannot branch from block ${blockId}`);
      check(signal);
      const branched = await conversations.fork(value.id, entry);
      changed(branched);
      select(branched.id);
      return { conversationId: conversations.wireID(branched.id) };
    }),
    "conversations.edit": command("conversations.edit", async (value, { blockId, text }, signal) => {
      const index = messageIndex(value, blockId);
      const target = index < 0 || value.running ? undefined : value.messages.slice(0, index + 1).findLast(message => message.role === "user");
      if (target?.parentEntry === undefined) throw refused(`cannot rerun from block ${blockId}`);
      check(signal);
      const replacement = await rerun(value.id, target.parentEntry, String(text));
      changed(replacement);
      select(replacement.id);
      return { conversationId: conversations.wireID(replacement.id) };
    }),
    "conversations.retryFailed": command("conversations.retryFailed", async (value, _params, signal) => {
      if (value.running || value.ending?.kind !== "failed") throw refused("the last reply did not fail");
      check(signal);
      await conversations.retry(value.id);
      return { conversationId: conversations.wireID(value.id) };
    }),
    "conversations.cancelQueued": command("conversations.cancelQueued", async (value, { blockId }) => {
      await conversations.cancelQueued(value.id, String(blockId).toLowerCase());
      return {};
    }),
    "conversations.setServices": command("conversations.setServices", async (value, params, signal) => {
      const found = (params.domains as string[]).map(domain => {
        try { return { domain, id: services.resolveService(domain).view.id }; }
        catch { return { domain, id: undefined }; }
      });
      const missing = found.filter(({ id }) => id === undefined);
      if (missing.length) throw refused(`unknown service: ${missing.map(({ domain }) => domain).join(", ")}`);
      check(signal);
      changed(await conversations.change(value.id, { services: [...new Set(found.flatMap(({ id }) => id ?? []))] }));
      return {};
    }),
  };
}
