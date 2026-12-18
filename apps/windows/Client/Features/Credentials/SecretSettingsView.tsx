import { useEffect, useState } from "react";
import { KeyRound, Plus } from "lucide-react";
import type { ActionPolicy, SecretInfo, SecretType } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { chevron, useAction, useLoad, useUnsavedEdits, wait, Empty, Field, Form, Group, Row, row, Select, type Base, type Failure, type Navigate } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";
import { SecretTypedFieldsEditor, secretFields, secretTitle, secretTypes } from "./SecretFieldsEditor";

const concealed = "••••••••";

function summary(item: SecretInfo) {
  if (!item.available) return t("Unavailable");
  if (!item.type) return t("Needs setup");
  return [secretTitle(item.type), item.serviceID].filter(Boolean).join(" · ");
}

export function Secrets({ push, onError }: { push: Navigate; onError: Failure }) {
  const [list] = useLoad(() => call("secrets", undefined), [], onError);
  return <>
    <Group footer={t("Secrets are stored on this PC and stay out of the conversation.")}>{row(t("Add Secret"), <Plus size={18} />, () => push({ type: "secret" }), undefined, "secret-settings-add")}</Group>
    {!list ? wait : !list.length ? <Empty text={t("No secrets saved")} /> : <Group>{list.map(item => <Row key={item.id} text={item.name} detail={summary(item)}
      icon={<KeyRound size={18} />} right={chevron} testID={"secret-settings-row-" + item.id} onClick={() => push({ type: "secretDetail", value: item.id })} />)}</Group>}
  </>;
}

export function SecretForm({ notify, onError, back }: Base) {
  const [type, setType] = useState<SecretType>("account");
  const [key, setKey] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const ready = !!key.trim() && secretFields(type).every(([name]) => values[name]);
  const saving = useUnsavedEdits(!!key || Object.values(values).some(Boolean));
  return <Form action={t("Save")} ready={ready} onError={onError} submit={field => saving(async () => {
    await call("secretAdd", { key: key.trim(), type, domain: field("domain").trim() || undefined, fields: values });
    notify(t("Secret saved"));
    back();
  })}>
    <Field label={t("Type")}><Select aria-label={t("Type")} data-testid="secret-editor-type" value={type} options={secretTypes()}
      onChange={event => { setType(event.target.value as SecretType); setValues({}); }} /></Field>
    <Field label={t("Key")} name="key" autoFocus required spellCheck={false} data-testid="secret-editor-key" value={key} onChange={event => setKey(event.target.value)} />
    <Field label={t("Website or service domain")} name="domain" spellCheck={false} placeholder="example.com" data-testid="secret-editor-domain" />
    <SecretTypedFieldsEditor type={type} values={values} onChange={setValues} />
  </Form>;
}

type Mode = { kind: "concealed" } | { kind: "revealed"; values: Record<string, string> } | { kind: "editing"; values: Record<string, string> };

export function SecretEntryDetail({ id, notify, onError, back }: Base & { id: string }) {
  const [entry, refresh] = useLoad(async () => (await call("secrets", undefined)).find(item => item.id === id), [id], onError);
  const [mode, setMode] = useState<Mode>({ kind: "concealed" });
  const [busy, run] = useAction(onError);
  const saving = useUnsavedEdits(mode.kind === "editing");
  useEffect(() => {
    const conceal = () => setMode(current => current.kind === "revealed" ? { kind: "concealed" } : current);
    window.addEventListener("blur", conceal);
    return () => window.removeEventListener("blur", conceal);
  }, []);
  if (!entry) return wait;
  const { type } = entry;
  const open = (kind: "revealed" | "editing") => void run(async () => setMode({ kind, values: await call("secretShow", { id }) }));
  const remove = () => void run(async () => { if (await call("secretRemove", { id })) { notify(t("Secret deleted")); back(); } });
  if (mode.kind === "editing" && type) return <Form action={t("Save")} onError={onError} ready={secretFields(type).every(([name]) => mode.values[name])}
    secondary={disabled => <Button disabled={disabled} data-testid="secret-detail-cancel" onClick={() => setMode({ kind: "concealed" })}>{t("Cancel")}</Button>}
    submit={() => saving(async () => { await call("secretUpdate", { id, fields: mode.values }); setMode({ kind: "concealed" }); notify(t("Secret saved")); })}>
    <SecretTypedFieldsEditor type={type} values={mode.values} onChange={values => setMode({ kind: "editing", values })} />
  </Form>;
  const shown = mode.kind === "revealed" ? mode.values : undefined;
  const labels = type ? secretFields(type) : entry.fields.map(name => [name, name] as const);
  return <>
    {entry.available && !type && <SecretFieldMapping id={id} stored={entry.fields} onError={onError} onMapped={refresh} />}
    <Group title={entry.name}>
      {!entry.available ? <Empty text={t("Unavailable")} /> : labels.map(([name, label]) => <Row key={name} text={label} right={<code className="secret-value">{shown?.[name] ?? concealed}</code>} />)}
      {entry.serviceID && <Row text={t("Service")} right={<span className="picker-help">{entry.serviceID}</span>} />}
    </Group>
    {entry.available && type && <SecretAccessRules entry={entry} onError={onError} onChange={refresh} />}
    <div className="card-actions">
      {entry.available && <Button disabled={busy} data-testid="secret-detail-show" onClick={() => shown ? setMode({ kind: "concealed" }) : open("revealed")}>{shown ? t("Hide") : t("Show")}</Button>}
      {type && <Button disabled={busy} data-testid="secret-detail-edit" onClick={() => open("editing")}>{t("Edit")}</Button>}
      <Button disabled={busy} data-tone="err" data-testid="secret-detail-delete" onClick={remove}>{t("Delete Secret")}</Button>
    </div>
  </>;
}

function SecretFieldMapping({ id, stored, onMapped, onError }: { id: string; stored: string[]; onMapped: () => void; onError: Failure }) {
  const [type, setType] = useState<SecretType>("account");
  const [fields, setFields] = useState<Record<string, string>>({});
  return <Group title={t("Needs setup")}><Form action={t("Save Type")} ready={secretFields(type).every(([name]) => fields[name])} onError={onError}
    submit={async () => { await call("secretMap", { id, type, fields }); onMapped(); }}>
    <Field label={t("Type")}><Select aria-label={t("Type")} data-testid="secret-mapping-type" value={type} options={secretTypes()} onChange={event => { setType(event.target.value as SecretType); setFields({}); }} /></Field>
    {secretFields(type).map(([name, label]) => <Field key={name} label={label}><Select aria-label={label} data-testid={"secret-mapping-" + name} placeholder={t("Choose")}
      value={fields[name] ?? ""} options={stored.map(item => [item, item] as const)} onChange={event => setFields({ ...fields, [name]: event.target.value })} /></Field>)}
  </Form></Group>;
}

function SecretAccessRules({ entry, onChange, onError }: { entry: SecretInfo; onChange: () => void; onError: Failure }) {
  const [saving, run] = useAction(onError);
  const rules = Object.entries(entry.access).sort(([a], [b]) => a.localeCompare(b));
  return <Group title={t("Allowed actions")} footer={rules.length ? undefined : t("Ox asks before any action uses this secret.")}>{rules.map(([consumer, policy]) => <Row key={consumer} text={consumer}
    testID={"secret-rule-" + consumer} right={<Select aria-label={consumer} disabled={saving} value={policy} options={[["inherit", t("Remove Rule")], ["ask", t("Ask")], ["allow", t("Allow")], ["block", t("Block")]]}
      onChange={event => { const value = event.target.value as ActionPolicy | "inherit"; void run(async () => { await call("secretAccess", { id: entry.id, consumer, value }); onChange(); }); }} />} />)}</Group>;
}
