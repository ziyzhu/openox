import type { ReactNode } from "react";
import type { ActionPolicy, ActionPolicyEntry, ActionPolicySelection, PolicyTarget } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { Empty, Group, Row, Select, chevron, useAction, useLoad, wait, type Failure, type Navigate } from "../../UI/SettingsComponents";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { ServiceAvatar } from "./ServiceAvatar";
import { t } from "../../../Windows/Renderer/L10n";

const titles = (): Record<ActionPolicy, string> => ({ ask: t("Ask"), allow: t("Allow"), block: t("Block") });
const groups = { conversations: "Conversations", models: "Models & secrets", web: "Web & browser", files: "Files & images", memory: "Memory", skills: "Skills",
  services: "Services", repositories: "Repositories", settings: "App settings" };
type ActionGroup = keyof typeof groups;
const groupTitles = (): Record<ActionGroup, string> => ({ conversations: t("Conversations"), models: t("Models & secrets"), web: t("Web & browser"), files: t("Files & images"),
  memory: t("Memory"), skills: t("Skills"), services: t("Services"), repositories: t("Repositories"), settings: t("App settings") });
const prefixes: Record<string, ActionGroup> = { conversation: "conversations", user: "conversations", provider: "models", secret: "models", web: "web", artifact: "files", vision: "files", widget: "files",
  fs: "files", output: "files", memory: "memory", skill: "skills", service: "services", repository: "repositories" };
const exceptions: Record<string, ActionGroup> = { "ox.app.renameConversation": "conversations", "ox.app.model": "models", "ox.app.defaultModel": "models", "ox.app.setModel": "models",
  "ox.app.setDefaultModel": "models", "ox.app.repositories": "repositories" };
const groupOf = (action: string): ActionGroup => exceptions[action] ?? prefixes[action.split(".")[1]!] ?? "settings";
export const actionGroupTitle = (group: string) => Object.hasOwn(groups, group) ? groupTitles()[group as ActionGroup] : t("Built Into Ox");
const resolvedTitle = ({ resolved }: ActionPolicySelection) => resolved ? titles()[resolved] : t("Default");

export function ActionPolicyPicker({ label, policy, target, changed, onError }: { label: string; policy: ActionPolicySelection; target: PolicyTarget; changed: () => void; onError: Failure }) {
  const [saving, run] = useAction(onError);
  const inherited = policy.inherited ? t("Default (%@)", titles()[policy.inherited]) : t("Default");
  return <Select aria-label={label} data-policy data-testid={"settings.actions.policy." + (target.action ?? target.service ?? "all")} disabled={saving} value={policy.selected} options={[["inherit", inherited], ...Object.entries(titles())]}
    onChange={event => {
      const value = event.target.value as ActionPolicy | "inherit";
      void run(async () => { await call("actionPolicy", { ...target, value }); changed(); });
    }} />;
}

function PolicyRows({ entries, target, changed, onError, trailing }: { entries: ActionPolicyEntry[]; target: PolicyTarget; changed: () => void; onError: Failure; trailing?: (id: string) => ReactNode }) {
  const shared = (label: string) => entries.filter(entry => entry.label === label).length > 1;
  return entries.map(entry => <Row key={entry.id} text={entry.label} detail={entry.description ?? (shared(entry.label) ? entry.id : undefined)} testID={"settings.actions.action." + entry.id}
    right={<><ActionPolicyPicker label={entry.label} policy={entry} target={{ ...target, action: entry.id }} changed={changed} onError={onError} />{trailing?.(entry.id)}</>} />);
}

export function ActionSettingsView({ push, onError }: { push: Navigate; onError: Failure }) {
  const [value, refresh] = useLoad(() => call("actionPolicies", undefined), [], onError);
  if (!value) return wait;
  return <>
    <Group footer={t("Each Action starts with its own default. A choice here applies to all Actions, and choices for a service or a single Action take priority. Allow never applies to Actions that ask by default; allow those individually.")}>
      <Row text={t("All Actions")} right={<ActionPolicyPicker label={t("All Actions")} policy={value.all} target={{}} changed={refresh} onError={onError} />} />
    </Group>
    <Group>
      <Row text={t("Built Into Ox")} icon={<span className="logo action-logo"><Cells size={12} /></span>} testID="settings.actions.builtIn"
        right={<><small>{resolvedTitle(value.builtIn)}</small>{chevron}</>} onClick={() => push({ type: "builtInActions" })} />
      {value.services.map(service => <Row key={service.id} text={service.name} icon={<ServiceAvatar icon={service.icon} size={22} id={service.id} />}
        right={<><small>{resolvedTitle(service)}</small>{chevron}</>} onClick={() => push({ type: "serviceActions", value: service.id })} />)}
    </Group>
  </>;
}

export function BuiltInActionSettingsView({ group, push, onError }: { group: string; push: Navigate; onError: Failure }) {
  const [value, refresh] = useLoad(() => call("actionPolicyEntries", {}), [], onError);
  if (!value) return wait;
  if (group) return <Group><PolicyRows entries={value.actions.filter(entry => groupOf(entry.id) === group)} target={{ builtIn: true }} changed={refresh} onError={onError} /></Group>;
  return <>
    <Group><Row text={t("All Built-in Actions")} right={<ActionPolicyPicker label={t("All Built-in Actions")} policy={value.all} target={{ builtIn: true }} changed={refresh} onError={onError} />} /></Group>
    <Group>{Object.entries(groupTitles()).map(([id, title]) => <Row key={id} text={title} right={chevron} testID={"settings.actions.group." + id} onClick={() => push({ type: "builtInActions", value: id })} />)}</Group>
  </>;
}

export function ServiceActionSettingsView({ id, title = t("All Service Actions"), status, onError, trailing }: { id: string; title?: string; status?: ReactNode; onError: Failure; trailing?: (action: string) => ReactNode }) {
  const [value, refresh] = useLoad(() => call("actionPolicyEntries", { service: id }), [id, !!status], onError);
  if (!value) return wait;
  return <>
    <Group><Row text={title} right={<ActionPolicyPicker label={title} policy={value.all} target={{ service: id }} changed={refresh} onError={onError} />} /></Group>
    {status ?? (value.actions.length ? <Group title={t("Actions")}><PolicyRows entries={value.actions} target={{ service: id }} changed={refresh} onError={onError} trailing={trailing} /></Group>
      : <Empty text={t("This service provides no actions.")} />)}
  </>;
}
