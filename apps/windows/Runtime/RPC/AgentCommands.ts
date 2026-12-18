import type { Conversations } from "../Conversations/ConversationManager";
import { remoteAgentBinding } from "../Agent/Connection/RemoteAgentBinding";
import { RemoteAgentDirectory, type RemoteAgent } from "../Agent/Connection/RemoteAgentDirectory";
import { Log, errorText } from "../../Diagnostics/Logging";
import { ProfileRPCError, type Handlers } from "./ProfileRPC";

type Row = { name: string; endpoint: string; status: "checking" | "online" | "offline"; implementation?: string; version?: string; machine?: string; folder?: string; error?: string;
  models: { provider: string; id: string; name: string; reasoning: boolean }[] };

export function agentRow(directory: RemoteAgentDirectory, agent: RemoteAgent): Row {
  const models = (directory.models.get(agent.endpoint) ?? []).map(({ reference, name, reasoning }) => ({ provider: reference.provider, id: reference.id, name, reasoning }));
  const status = directory.statuses.get(agent.endpoint);
  if (status?.kind === "online") return { name: agent.name, endpoint: agent.endpoint, status: "online", implementation: status.implementation, version: status.version, machine: status.machine, folder: status.cwd, models };
  if (status?.kind === "offline") return { name: agent.name, endpoint: agent.endpoint, status: "offline", error: status.error, models };
  return { name: agent.name, endpoint: agent.endpoint, status: "checking", models };
}

const invalid = () => new ProfileRPCError(-32000, "invalid agent endpoint");

export function agentCommands(conversations: Conversations, check: (signal: AbortSignal) => void): Handlers {
  const directory = () => conversations.agents;
  const endpointOf = (params: Record<string, unknown>) => {
    const endpoint = typeof params.endpoint === "string" ? RemoteAgentDirectory.endpoint(params.endpoint) : undefined;
    if (!endpoint) throw invalid();
    return endpoint;
  };
  return {
    "agents.list": async (_params, signal) => {
      check(signal);
      await directory().refreshAll();
      Log.agent.debug(`ProfileRPC.agents.list count=${directory().agents.length}`);
      return { agents: directory().agents.map(agent => agentRow(directory(), agent)) };
    },
    "agents.add": async (params, signal) => {
      check(signal);
      const endpoint = endpointOf(params);
      const agent = directory().add(String(params.name ?? ""), endpoint);
      await directory().refresh(endpoint);
      Log.agent.info(`ProfileRPC.agents.add endpoint=${endpoint}`);
      return { agent: agentRow(directory(), agent) };
    },
    "agents.remove": async (params, signal) => {
      check(signal);
      const endpoint = endpointOf(params);
      directory().remove(endpoint);
      Log.agent.info(`ProfileRPC.agents.remove endpoint=${endpoint}`);
      return {};
    },
    "agents.conversations": async (params, signal) => {
      check(signal);
      const endpoint = endpointOf(params);
      let listing: unknown;
      try { listing = await directory().client(endpoint).call("conversations.list"); }
      catch (error) { throw new ProfileRPCError(-32000, errorText(error)); }
      const known = new Map<string, string>();
      await conversations.list((summary, metadata) => {
        const binding = remoteAgentBinding(metadata);
        if (binding?.endpoint === endpoint && binding.conversationID && !known.has(binding.conversationID)) known.set(binding.conversationID, conversations.wireID(summary.id));
      });
      const rows = (listing as { conversations?: unknown } | null)?.conversations;
      return { conversations: (Array.isArray(rows) ? rows : []).flatMap((value: Record<string, unknown>) => typeof value?.id !== "string" ? [] : [{
        id: value.id, title: typeof value.title === "string" ? value.title : "", cwd: typeof value.cwd === "string" ? value.cwd : "",
        state: typeof value.state === "string" ? value.state : "idle", origin: typeof value.origin === "string" ? value.origin : "terminal",
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "", ...known.has(value.id) ? { hostConversationId: known.get(value.id) } : {} }]) };
    },
  };
}
