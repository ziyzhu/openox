import { useEffect, useState } from "react";
import { Check, Monitor, Plus, Server, Trash2 } from "lucide-react";
import type { AgentChoice, AgentList, AgentModel, Snapshot } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { IconButton } from "../../UI/Surfaces";
import { chevron, Form, Group, Row, row, wait, type Failure, type Navigate } from "../../UI/SettingsComponents";
import { t } from "../../../Windows/Renderer/L10n";

export const localAgentName = () => t("This PC");

export function useAgents(onError: Failure, refresh = true) {
  const [list, setList] = useState<AgentList>();
  useEffect(() => {
    let live = true;
    void call("agents", undefined).then(value => { if (live) setList(value); }, onError);
    if (refresh) void call("agentRefresh", {}).then(value => { if (live) setList(value); }, onError);
    return () => { live = false; };
  }, [onError, refresh]);
  return [list, setList] as const;
}

const reachability = (status: AgentChoice["status"]) => status === "online" ? t("Reachable") : status === "offline" ? t("Unavailable") : t("Checking…");
const code = (text: string) => text.split("`").map((part, index) => index % 2 ? <code key={index}>{part}</code> : part);
const sameModel = (a?: AgentModel, b?: AgentModel) => a?.provider === b?.provider && a?.id === b?.id;
const hostOf = (address: string) => address.trim().replace(/^[a-z]+:\/\//i, "").split(/[:/?#]/)[0] ?? "";

export function validAddress(address: string) {
  const trimmed = address.trim();
  if (!trimmed) return false;
  const url = URL.parse(trimmed.includes("://") ? trimmed : "ws://" + trimmed);
  return !!url && (url.protocol === "ws:" || url.protocol === "wss:") && !!url.hostname;
}

export function agentDefaultValue(state: Snapshot, list: AgentList) {
  const agent = list.agents.find(item => item.endpoint === list.defaultEndpoint);
  const model = agent ? agent.models.find(item => sameModel(item, agent.defaultModel))?.name : state.selectedModel?.name ?? t("Not configured");
  return model ? (agent?.name ?? localAgentName()) + " · " + model : agent!.name;
}

export function DefaultAgentSettingsSection({ state, selected, inactive, push, onError }: { state: Snapshot; selected: boolean; inactive?: string; push: Navigate; onError: Failure }) {
  const [list] = useAgents(onError, false);
  if (!selected) return <Group footer={t("Use this Profile to change its agent, permissions, services, and secrets.")}>
    <Row text={t("Default agent")} right={<span className="row-value">{inactive ?? localAgentName()}</span>} testID="settings.defaultAgent" />
  </Group>;
  return <Group footer={t("Used for new conversations. Existing conversations keep their agent and model.")}>
    <Row text={t("Default agent")} right={<><span className="row-value ellipsis">{list ? agentDefaultValue(state, list) : ""}</span>{chevron}</>}
      testID="settings.defaultAgent" onClick={() => push({ type: "agents" })} />
  </Group>;
}

export function AgentSettings({ state, push, onError }: { state: Snapshot; push: Navigate; onError: Failure }) {
  const [list, setList] = useAgents(onError);
  if (!list) return wait;
  const { defaultEndpoint } = list;
  const defaultAgent = list.agents.find(agent => agent.endpoint === defaultEndpoint);
  const setDefault = (endpoint: string | null) => {
    if (endpoint === (defaultEndpoint ?? null)) return;
    void call("agentDefault", { endpoint }).then(setList, onError);
  };
  const selected = (chosen: boolean) => chosen ? <Check size={17} className="tint" aria-label={t("Selected")} /> : undefined;
  return <>
    <Group footer={code(t("New conversations use the default agent. Add pi running on another computer with `ox agent serve`, using its Tailscale name such as my-mac.tailnet.ts.net. It keeps Ox's tools and context."))}>
      <Row text={localAgentName()} icon={<Monitor size={18} />} right={selected(!defaultEndpoint)} testID="settings.agents.row.local" onClick={() => setDefault(null)} />
      {list.agents.map(agent => <div className="agent-row" key={agent.endpoint}>
        <Row text={agent.name} detail={reachability(agent.status)} icon={<Server size={18} />} right={selected(agent.endpoint === defaultEndpoint)}
          testID={"settings.agents.row." + agent.endpoint} onClick={() => setDefault(agent.endpoint)} />
        <IconButton label={t("Remove")} data-testid={"settings.agents.remove." + agent.endpoint} onClick={() => void call("agentRemove", { endpoint: agent.endpoint }).then(setList, onError)}><Trash2 size={16} /></IconButton>
      </div>)}
      {row(t("Add Remote Agent"), <Plus size={18} />, () => push({ type: "agentAdd" }), undefined, "settings.agents.add")}
    </Group>
    {defaultAgent ? <Group footer={t("Used for new conversations on %@. Agent default follows the model set on that computer. Existing conversations keep their model.", defaultAgent.name)}>
      <Row text={t("Model")} right={<><span className="row-value ellipsis">{defaultAgent.defaultModel && defaultAgent.models.find(item => sameModel(item, defaultAgent.defaultModel))?.name || t("Agent default")}</span>{chevron}</>}
        disabled={!defaultAgent.models.length} testID="settings.defaultModel" onClick={() => push({ type: "agentModel", value: defaultAgent.endpoint })} />
    </Group> : <Group footer={t("Used for new conversations on this device. Existing conversations keep their model.")}>
      <Row text={t("Model")} right={<><span className="row-value ellipsis">{state.selectedModel?.name ?? t("Not configured")}</span>{chevron}</>}
        testID="settings.defaultModel" onClick={() => push({ type: "models" })} />
    </Group>}
  </>;
}

export function AgentDefaultModel({ endpoint, back, onError }: { endpoint: string; back: () => void; onError: Failure }) {
  const [list, setList] = useAgents(onError, false);
  const agent = list?.agents.find(item => item.endpoint === endpoint);
  if (!agent) return wait;
  const saved = agent.models.find(item => sameModel(item, agent.defaultModel));
  const choose = (model: AgentModel | null) => void call("agentDefaultModel", { endpoint, model }).then(value => { setList(value); back(); }, onError);
  return <Group>
    <Row text={t("Agent default")} right={!saved ? <Check size={17} className="tint" aria-label={t("Selected")} /> : undefined} testID="settings.defaultModelOption.agent" onClick={() => choose(null)} />
    {agent.models.map(model => <Row key={model.provider + "/" + model.id} text={model.name} detail={model.provider} testID={"settings.defaultModelOption." + model.id}
      right={saved && sameModel(saved, model) ? <Check size={17} className="tint" aria-label={t("Selected")} /> : undefined} onClick={() => choose({ provider: model.provider, id: model.id })} />)}
  </Group>;
}

export function RemoteAgentCreation({ onAdded, back, onError }: { onAdded: (endpoint: string) => void; back: () => void; onError: Failure }) {
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  return <Form action={t("Add")} busyAction={t("Adding…")} ready={validAddress(address)} onError={onError} submit={async () => {
    const known = (await call("agents", undefined)).agents.map(agent => agent.endpoint);
    const added = await call("agentAdd", { name: name.trim() || hostOf(address), address });
    const endpoint = added.agents.find(agent => !known.includes(agent.endpoint))?.endpoint;
    if (endpoint) onAdded(endpoint);
    back();
  }}>
    <input className="select" aria-label={t("Name")} placeholder={t("Name")} data-testid="settings.agents.add.name" autoFocus maxLength={100} value={name} onChange={event => setName(event.target.value)} />
    <input className="select" aria-label={t("Address")} placeholder="my-mac.tailnet.ts.net" data-testid="settings.agents.add.endpoint" spellCheck={false} autoCapitalize="off" autoComplete="off" inputMode="url"
      value={address} onChange={event => setAddress(event.target.value)} />
    <p className="picker-help">{code(t("Run `ox agent serve` on the computer, then enter the address it prints, or just its Tailscale name. Tailscale names use wss:// and port 9878 by default."))}</p>
  </Form>;
}
