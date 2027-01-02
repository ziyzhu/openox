import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, BookOpen, Brain, CircleX, FileText, Folder, FolderInput, HardDrive, PencilLine, Trash2, UserRound } from "lucide-react";
import type { Snapshot } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { useCopyFeedback } from "../../UI/CopyFeedback";
import { Button } from "../../UI/Surfaces";
import { useAction, useLoad, useUnsavedEdits, wait, chevron, Field, Form, Group, Row, row, Switch, type Failure, type Notify, type Navigate } from "../../UI/SettingsComponents";
import { DefaultAgentSettingsSection } from "../Settings/AgentSettingsView";
import { t } from "../../../Windows/Renderer/L10n";

export function ProfilePage({ id, state, push, notify, onError, update, back, progress }: { id: string; state: Snapshot; push: Navigate; notify: Notify; onError: Failure;
  update: (value: Snapshot) => void; back: () => void; progress?: number }) {
  const [saving, run] = useAction(onError);
  const [operation, setOperation] = useState<"use" | "move" | "export" | "remove">();
  const profile = state.profiles.find(item => item.id === id);
  const [connections, setConnections] = useState<boolean>();
  const [detail] = useLoad(() => call("profileDetail", { id }), [id, state.profile.id], onError);
  if (!profile || !detail) return wait;
  const selected = id === state.profile.id;
  const external = profile.location === "external";
  const open = (type: string, value?: string) => push({ type, value, profile: selected ? undefined : id });
  const perform = (kind: typeof operation, action: () => Promise<unknown>) => {
    setOperation(kind);
    void run(action).finally(() => setOperation(undefined));
  };
  const use = () => perform("use", async () => update(await call("profileSwitch", { id })));
  const useButton = <Button small tone={selected ? undefined : "primary"} disabled={selected || saving} busy={operation === "use" && t("Opening…")} aria-label={selected ? t("Current Profile") : t("Use this Profile")}
    data-testid="settings.profileSelection" onClick={use}>{selected ? t("In Use") : t("Use")}</Button>;
  if (detail.state === "needsOpening") return <Group footer={t("Use this Profile to update it and see what’s inside.")}><Row text={profile.name} icon={<UserRound size={18} />} right={useButton} /></Group>;
  const progressValue = (kind: typeof operation) => operation === kind && progress !== undefined ? <span className="row-value" role="status">{Math.round(progress * 100)}%</span> : undefined;
  return <>
    <Group>
      <Row text={profile.name} icon={<UserRound size={18} />} right={useButton} />
    </Group>
    <DefaultAgentSettingsSection state={state} selected={selected} inactive={detail.agent} push={push} onError={onError} />
    <Group>
      {row(t("Files"), <Folder size={18} />, () => open("files", ""), undefined, "settings.files")}
      {row(t("Skills"), <BookOpen size={18} />, () => open("skills"), undefined, "settings.skills")}
      {row(t("Memory"), <Brain size={18} />, () => open("memory", "MEMORY.md"), undefined, "settings.memory")}
      {row(t("Personal Context"), <FileText size={18} />, () => open("memory", "SOUL.md"))}
    </Group>
    <Group>
      {row(t("Rename Profile"), <PencilLine size={18} />, () => push({ type: "profileRename", value: id }), undefined, "settings.profileRename." + id)}
      {row(t("Open Profile Folder"), <HardDrive size={18} />, () => void call("profileReveal", { id }).catch(onError), profile.folder, "settings.profileDetail")}
      <Row text={t("Move Profile…")} icon={<FolderInput size={18} />} right={progressValue("move") ?? chevron} testID={"settings.profileMove." + id} disabled={saving}
        onClick={() => perform("move", async () => { const moved = await call("profileMove", { id }); if (moved) { update(moved); notify(t("Profile moved")); } })} />
    </Group>
    <Group footer={t("Off by default. While this Profile is in use, other devices on your Tailscale network can connect to Ox, manage conversations, and run tools. Keep Ox open while connected. Only enable this on a trusted network.")}>
      <Row text={t("Allow Connections")} right={<Switch label={t("Allow Connections")} testID="settings.allowConnections" checked={selected ? state.allowsConnections : connections ?? detail.allowsConnections} disabled={saving}
        onChange={event => { const allowed = event.target.checked; void run(async () => { update(await call("profileAllowConnections", { id, allowed })); setConnections(allowed); }); }} />} />
    </Group>
    <Group footer={t("Keep the copy somewhere outside this PC to have it if the PC is lost. Credentials and device permissions aren't included.")}>
      <Row text={t("Export Copy…")} icon={<ArrowDownToLine size={18} />} right={progressValue("export") ?? chevron} testID={"settings.profileExport." + id} disabled={saving}
        onClick={() => perform("export", async () => { if (await call("profileBackup", { id })) notify(t("Profile copy exported")); })} />
    </Group>
    <Group>
      <Row text={external ? t("Close Profile") : t("Delete Profile")} icon={external ? <CircleX size={18} /> : <Trash2 size={18} />} destructive disabled={saving} testID={"settings.profileDelete." + id}
        onClick={() => perform("remove", async () => { const value = await call("profileRemove", { id }); if (value) { update(value); back(); notify(external ? t("Profile closed") : t("Profile deleted")); } })} />
    </Group>
  </>;
}

export function NameForm({ label, initial = "", save, onError }: { label: string; initial?: string; save: (name: string) => Promise<unknown>; onError: Failure }) {
  const [name, setName] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { const timer = setTimeout(() => { field.current?.focus(); field.current?.select(); }, 60); return () => clearTimeout(timer); }, []);
  return <Form action={t("Save")} ready={!!name.trim()} onError={onError} submit={() => save(name)}>
    <Field label={label} ref={field} autoFocus value={name} onChange={event => setName(event.target.value)} maxLength={120} required />
  </Form>;
}

export function Editor({ initial, name, save, onError, readOnly = false }: { initial: string; name: string; save: (value: string) => Promise<unknown>; onError: Failure; readOnly?: boolean }) {
  const [value, setValue] = useState(initial);
  const saving = useUnsavedEdits(!readOnly && value !== initial);
  return <Form className="flex-editor" action={readOnly ? undefined : t("Save")} ready={!readOnly} onError={onError} submit={() => saving(() => save(value))}>
    <textarea className="select" aria-label={name} value={value} onChange={event => setValue(event.target.value)} readOnly={readOnly} spellCheck={false} />
  </Form>;
}

export function Memory({ name, profile, notify, onError }: { name: "MEMORY.md" | "SOUL.md"; profile?: string; notify: Notify; onError: Failure }) {
  const [value] = useLoad(() => call("memory", { name, profile }), [name, profile], onError);
  if (value === undefined) return wait;
  return <PersonalContextEditor key={name} name={name} profile={profile} initial={value} notify={notify} onError={onError} />;
}

function PersonalContextEditor({ name, profile, initial, notify, onError }: { name: "MEMORY.md" | "SOUL.md"; profile?: string; initial: string; notify: Notify; onError: Failure }) {
  const [draft, setDraft] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [copied, copy] = useCopyFeedback(onError);
  const pending = useRef<string>(undefined);
  pending.current = draft === saved ? undefined : draft;
  useEffect(() => () => { if (pending.current !== undefined) void call("memory", { name, value: pending.current, profile }).catch(onError); }, [name, profile, onError]);
  const memory = name === "MEMORY.md";
  const id = memory ? "settings.memory" : "settings.personalContext";
  return <Form className="flex-editor" action={t("Save")} ready={draft !== saved} onError={onError}
    secondary={() => <Button data-testid={id + "Copy"} disabled={!draft} onClick={() => copy(draft)}>{copied ? t("Copied") : t("Copy")}</Button>}
    submit={async () => { await call("memory", { name, value: draft, profile }); setSaved(draft); notify(t("Saved")); }}>
    {memory && <p className="picker-help">{t("Ox reads this before every conversation. Keep it short and durable - preferences, who you are, standing instructions. Markdown is fine.")}</p>}
    <textarea className="select" aria-label={memory ? t("Memory") : t("Personal context")} data-testid={id + "Editor"} value={draft} onChange={event => setDraft(event.target.value)} spellCheck={false} />
  </Form>;
}
