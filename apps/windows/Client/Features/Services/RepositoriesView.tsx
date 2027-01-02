import { useState } from "react";
import { ArrowDownToLine, Cloud, Folder, FolderOpen, HardDrive, Link, Plus, Unplug } from "lucide-react";
import type { RepositoryInfo } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { useAction, useLoad, wait, chevron, Group, Row, row, Select, Switch, type Failure, type Notify, type Navigate } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { appLocale, t } from "../../../Windows/Renderer/L10n";

const ownership = (provenance: RepositoryInfo["provenance"]) => provenance === "bundled" ? t("Services and shared skills included with Ox.")
  : provenance === "local" ? t("Services and shared skills you can edit on this PC. Available across Profiles.") : undefined;
const icons = { remote: <Cloud size={18} />, mounted: <FolderOpen size={18} />, local: <HardDrive size={18} />, bundled: <HardDrive size={18} /> };
const syncedText = (time?: number) => time ? new Date(time).toLocaleString(appLocale(), { dateStyle: "medium", timeStyle: "short" }) : undefined;

export function repositoryStatus({ provenance, synced }: RepositoryInfo) {
  if (provenance === "bundled") return t("Included with Ox");
  if (provenance !== "remote") return;
  return synced ? t("Last synced %@", syncedText(synced)!) : t("Last sync unavailable");
}

export function Repositories({ notify, onError, push, recount }: { notify: Notify; onError: Failure; push: Navigate; recount?: () => void }) {
  const [value, refresh] = useLoad(async () => {
    const [list, conflicts] = await Promise.all([call("repositoryList", undefined), call("repositoryConflicts", undefined)]);
    return { ...list, conflicts };
  }, [], onError);
  const [enabled, setEnabled] = useState<Record<string, boolean>>({});
  const [busy, run] = useAction(onError);
  const toggle = (id: string, next: boolean) => {
    setEnabled(current => ({ ...current, [id]: next }));
    void call("repositorySetEnabled", { id, enabled: next }).then(recount).catch(error => { setEnabled(current => ({ ...current, [id]: !next })); onError(error); });
  };
  const repositories = value?.repositories;
  return <>
    <Group>
      {row(t("Connect Git Repository"), <Link size={18} />, () => push({ type: "gitRepository" }))}
      <Row text={t("Add Repository Folder")} icon={<Plus size={18} />} right={chevron} onClick={busy ? undefined : () => void run(async () => { if (await call("repositoryAdd", undefined)) { refresh(); notify(t("Repository added")); } })} />
    </Group>
    {!repositories ? wait : <Group title={t("Repositories")} footer={t("Repositories provide services and shared skills. Your personal skills are stored in your Profile.")}>{repositories.map(item => {
      const host = item.origin ? URL.parse(item.origin)?.host : undefined;
      const source = { bundled: t("Included with Ox"), local: t("Editable on this PC"), mounted: t("Mounted folder"), remote: host ?? t("Repository") }[item.provenance];
      const detail = item.error ?? t("%lld services · %lld skills · %@", item.services.filter(service => service.enabled).length, item.skills.length, source).replace(/^1 services/, "1 service").replace("· 1 skills", "· 1 skill");
      return <div className="repository-row" key={item.id}>
        <Switch label={t("Enable %@", item.name)} checked={enabled[item.id] ?? item.enabled} onChange={event => toggle(item.id, event.target.checked)} />
        <Row text={item.name} icon={icons[item.provenance]} detail={detail} right={chevron} testID={"settings.repository." + item.id} onClick={() => push({ type: "repositoryDetail", value: item.id })} />
      </div>;
    })}</Group>}
    {!!value?.conflicts.length && <Group title={t("Conflicts")} footer={t("Choose which repository provides each service. Ox never combines implementations.")}>
      {value.conflicts.map(conflict => <Row key={conflict.service} text={conflict.service} right={
        <Select aria-label={t("Source for %@", conflict.service)} value={conflict.selectedRepository ?? ""} placeholder={conflict.selectedRepository ? undefined : t("Choose")}
          options={conflict.candidates.map(candidate => [candidate.repository, candidate.name])}
          onChange={event => void call("repositoryResolve", { service: conflict.service, repository: event.target.value }).then(refresh, onError)} />} />)}
    </Group>}
  </>;
}

const footers = (provenance: RepositoryInfo["provenance"]) => provenance === "remote"
  ? t("The remote repository is the source of truth. Sync replaces these files, including local edits. Copy the folder elsewhere to keep your changes.")
  : provenance === "local" ? t("These files belong to you. Copy the complete folder to back up or transfer this repository.") : undefined;

export function RepositoryDetail({ id, push, back, onError, notify, recount }: { recount?: () => void; id: string; push: Navigate; back: () => void; onError: Failure; notify: Notify }) {
  const [value, refresh] = useLoad(() => call("repositoryDetails", { id }), [id], onError);
  const [enabled, setEnabled] = useState<Record<string, boolean>>({});
  const [busy, run] = useAction(onError);
  if (!value) return wait;
  const { provenance, origin, synced, error, services, skills } = value;
  const connected = provenance === "remote" || provenance === "mounted";
  const toggle = (service: string, next: boolean) => {
    setEnabled(current => ({ ...current, [service]: next }));
    void call("repositorySetEnabled", { id, service, enabled: next }).then(recount).catch(error => { setEnabled(current => ({ ...current, [service]: !next })); onError(error); });
  };
  return <>
    {error && <p className="group-error" role="alert">{error}</p>}
    <Group title={value.name} footer={ownership(provenance)}>
      {provenance === "remote" ? <Row text={t("Last Synced")} right={<small>{syncedText(synced) ?? t("Unavailable")}</small>} />
        : <Row text={t("Source")} right={<small>{provenance === "bundled" ? t("Included with Ox") : provenance === "local" ? t("Editable on this PC") : t("Mounted folder")}</small>} />}
      {origin && <Row text={t("Origin")} right={<small className="ellipsis" title={origin}>{origin}</small>} />}
      {value.commit && <Row text={t("Commit")} right={<small>{value.commit.slice(0, 12)}</small>} />}
    </Group>
    {!!services.length && <Group title={t("Services")}>{services.map(service => <div className="repository-row" key={service.id}>
      <Switch label={t("Enable %@", service.name)} checked={enabled[service.id] ?? service.enabled} onChange={event => toggle(service.id, event.target.checked)} />
      <Row text={service.name} detail={service.name === service.id ? undefined : service.id} right={chevron} onClick={() => push({ type: "service", value: service.runtime })} /></div>)}</Group>}
    {!!skills.length && <Group title={t("Skills")}>{skills.map(skill => <Row key={skill} text={"/" + skill}
      onClick={() => push({ type: "file", value: value.path + "/skills/" + skill + "/SKILL.md" })} right={chevron} />)}</Group>}
    <Group footer={footers(provenance)}>
      {row(t("Location"), <Folder size={18} />, () => push({ type: "files", value: value.path }), value.path, "settings.repositoryFiles." + id)}
      {id === "local" && services.length + skills.length > 0 && row(t("Export Local Repository"), <ArrowDownToLine size={18} />,
        () => void call("repositoryExportLocal", undefined).then(saved => { if (saved) notify(t("Repository exported")); }, onError))}
    </Group>
    {connected && <div className="fields"><div className="card-actions">
      <Button tone="primary" busy={busy && t("Syncing…")} disabled={busy} data-testid={"settings.repositoryUpdate." + id} onClick={() => void run(async () => { await call("repositorySync", { id }); refresh(); notify(t("Repository synced")); })}>{t("Sync")}</Button>
      <Button disabled={busy} onClick={() => void call("repositoryRemove", { id }).then(removed => { if (removed) back(); }, onError)}><Unplug size={15} />{t("Disconnect")}</Button>
    </div></div>}
  </>;
}
