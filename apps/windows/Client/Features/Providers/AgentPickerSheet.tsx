import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import type { AgentChoice, AgentList, AgentModel, AgentSelection, ConversationAgent, ModelChoice, Thinking } from "../../../Windows/Shared/contracts";
import { thinkingLevels } from "../../../Windows/Shared/contracts";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Select } from "../../UI/SettingsComponents";
import { IconButton, TextButton } from "../../UI/Surfaces";
import { localAgentName } from "../Settings/AgentSettingsView";
import { thinkingName } from "./ModelPickerContent";
import { t } from "../../../Windows/Renderer/L10n";

const known = (level?: string) => (thinkingLevels as readonly string[]).includes(level ?? "") ? level as Thinking : undefined;
export const agentThinkingName = (level: string) => known(level) ? thinkingName(known(level)!) : level;
const key = (model?: AgentModel) => model ? model.provider + "/" + model.id : "";

export function draftAgent(list: AgentList | undefined, selection: AgentSelection | null | undefined, temporary: boolean): ConversationAgent | undefined {
  const choice = list?.agents.find(item => item.endpoint === (selection?.endpoint ?? list.defaultEndpoint));
  if (!choice || selection === null || temporary) return undefined;
  const model = selection?.model ?? choice.defaultModel;
  const current = choice.models.find(item => item.provider === model?.provider && item.id === model.id);
  return { endpoint: choice.endpoint, name: choice.name, status: choice.status, link: "idle", machine: choice.machine, model, modelName: current?.name, models: choice.models,
    thinking: selection?.thinking ?? choice.defaultThinking, thinkingLevels: current?.thinkingLevels ?? ["off"], folder: selection?.folder, cwd: choice.cwd, repositories: [] };
}

export const agentModelChoice = (agent: ConversationAgent): ModelChoice => ({ provider: agent.name, id: agent.model?.id ?? "", name: agent.modelName ?? t("Agent default"), reasoning: false });
export const agentThinking = (agent: ConversationAgent) => agent.thinking === "off" ? undefined : known(agent.thinking);

const subtitle = (agent: AgentChoice) => agent.status === "online" ? agent.machine ?? t("Online") : agent.status === "offline" ? t("Offline") : t("Checking…");

export function AgentSelectionGroup({ list, agent, canChange, choose, add, refresh, refreshing }: {
  list?: AgentList; agent?: ConversationAgent; canChange: boolean; choose: (endpoint: string | null) => void; add: () => void; refresh: () => void; refreshing: boolean;
}) {
  const choice = list?.agents.find(item => item.endpoint === agent?.endpoint);
  const release = [choice?.implementation, choice?.version].filter(Boolean).join(" ");
  const status = choice?.status ?? agent?.status;
  return <div className="agent-controls" data-testid="conversation.agentSelection">
    <label className="picker-label">{t("Agent")}
      <Select aria-label={t("Agent")} data-testid="conversation.agentMenu" disabled={!canChange} value={agent?.endpoint ?? ""}
        options={[["", localAgentName()], ...(list?.agents ?? []).map(item => [item.endpoint, item.name + " · " + subtitle(item)] as const)]}
        onChange={event => choose(event.target.value || null)} />
    </label>
    {canChange ? <TextButton data-testid="conversation.agentAdd" onClick={add}>{t("Add Remote Agent…")}</TextButton>
      : <p className="picker-help">{t("Start a new conversation to change agent.")}</p>}
    {agent && <div className="agent-status" data-testid="conversation.agentStatus">
      <b>{t("Status")}</b>
      <span className="agent-tags">
        <span className="tag" data-tone={status === "online" ? "info" : status === "offline" ? "err" : "unk"}>{status === "online" ? t("Online") : status === "offline" ? t("Offline") : t("Checking…")}</span>
        {status === "online" && release && <span className="tag" data-tone="unk" data-testid="conversation.agentStatus.version">{release}</span>}
      </span>
      <IconButton label={refreshing ? t("Refreshing agents…") : t("Refresh agents")} data-testid="conversation.agentRefresh" disabled={refreshing} onClick={refresh}>
        {refreshing ? <Cells size={15} animated /> : <RefreshCw size={15} />}</IconButton>
    </div>}
  </div>;
}

export function RemoteAgentModelPicker({ agent, header, change }: { agent: ConversationAgent; header: ReactNode; change: (value: { model?: AgentModel; thinking?: string }) => void }) {
  const levels = agent.thinkingLevels;
  const folder = agent.cwd ?? agent.folder;
  return <div className="model-controls" data-testid="conversation.agentModels">
    <p className="picker-help">{t("Runs on %@ with its own tools, plus Ox's tools and context.", agent.machine ?? agent.name)}</p>
    {header}
    <label className="picker-label">{t("Model")}
      <Select aria-label={t("Model")} data-testid="conversation.agentModelMenu" disabled={!agent.models.length} placeholder={t("Agent default")} value={key(agent.model)}
        options={agent.models.map(model => [key(model), model.name] as const)}
        onChange={event => { const model = agent.models.find(item => key(item) === event.target.value); if (model) change({ model: { provider: model.provider, id: model.id } }); }} />
    </label>
    {levels.length > 1 && <label className="picker-label">{t("Thinking level")}
      <Select aria-label={t("Thinking level")} data-testid="conversation.modelThinkingLevel" placeholder={t("Agent default")} value={agent.thinking ?? ""}
        options={levels.map(level => [level, agentThinkingName(level)] as const)} onChange={event => change({ thinking: event.target.value })} />
    </label>}
    {folder && <div className="agent-folder" title={folder} data-testid="conversation.agentFolder"><b>{t("Folder")}</b><span className="ellipsis">{folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder}</span></div>}
  </div>;
}
