import { useState } from "react";
import { ArrowDownToLine, BookOpen, Check, Globe2, Pencil, Plus, Share, Trash2 } from "lucide-react";
import type { SkillDetail } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { RemovableChip, Chip } from "../../UI/Chip";
import { useAction, useLoad, useUnsavedEdits, wait, chevron, Empty, Field, Form, Group, Row, row, SearchBox, type Failure, type Notify, type Navigate } from "../../UI/SettingsComponents";
import { ServiceAvatar } from "../Services/ServiceAvatar";
import { Sheet } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

const matches = (query: string, ...values: string[]) => values.some(value => value.toLowerCase().includes(query.trim().toLowerCase()));
const slug = (raw: string) => {
  const value = raw.trim().replace(/^\/+/, "").toLowerCase();
  return value.includes(":") ? "" : value.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
};

export function Skills({ profile, push, onError }: { profile?: string; push: Navigate; onError: Failure }) {
  const [value, refresh] = useLoad(() => Promise.all([call("skills", { profile }), call("skillConflicts", { profile })]), [profile], onError);
  const [busy, run] = useAction(onError);
  const [search, setSearch] = useState("");
  const [skills, conflicts] = value ?? [];
  const shown = skills?.filter(skill => skill.source !== "system");
  const entries = shown?.filter(skill => matches(search, skill.name, skill.description));
  return <>
    <SearchBox value={search} onChange={setSearch} label={t("Search skills")} testID="settings.skills.search" />
    <Group>
      {row(t("New Skill"), <Plus size={18} />, () => push({ type: "skill", value: "" }), undefined, "settings.skillCreate")}
      {row(t("Import Skill"), <ArrowDownToLine size={18} />, () => void call("skillImport", { profile }).then(proposal => { if (proposal) push({ type: "skillImport", proposal }); }, onError))}
    </Group>
    {conflicts?.map(({ name, candidates, selected }) => <Group key={name} title={"/" + name} footer={candidates.length ? t("Choose a source") : t("The selected source is unavailable.")}>
      {candidates.map(candidate => <Row key={candidate.id} text={candidate.name} disabled={busy} testID={`skill.source.${name}.${candidate.id}`}
        right={candidate.id === selected ? <Check size={17} className="tint" aria-label={t("Selected")} /> : <span />}
        onClick={() => void run(async () => { await call("skillSelect", { name, source: candidate.id, profile }); refresh(); })} />)}
    </Group>)}
    {!entries ? wait : entries.length ? <Group>
      {entries.map(item => row("/" + item.name, <BookOpen size={18} />, () => push({ type: "skill", value: item.name }), item.description, "settings.skill." + item.name))}
    </Group> : shown?.length && search.trim() ? <Empty text={t("No results for “%@”", search.trim())} />
      : !conflicts?.length && <Empty text={t("No skills yet. Add a skill, then type / in a conversation to drop its instructions into the message.")} />}
  </>;
}

type EditorProps = { name: string; profile?: string; push: Navigate; notify: Notify; onError: Failure; back: () => void };
const blank: SkillDetail = { name: "", description: "", instructions: "", services: [], source: "profile", owner: "My Skills", writable: true, local: false };

export function SkillEditor(props: EditorProps) {
  const { name, profile, onError } = props;
  const [value] = useLoad(async () => {
    const [skill, skills] = await Promise.all([name ? call("skillRead", { name, profile }) : blank, call("skills", { profile })]);
    return { skill, others: skills.filter(item => item.name !== name) };
  }, [name, profile], onError);
  return value ? <SkillForm key={name} {...props} {...value} /> : wait;
}

function SkillForm({ name: original, profile, push, notify, onError, back, skill, others }: EditorProps & { skill: SkillDetail; others: { name: string; owner: string; source: string }[] }) {
  const [draft, setDraft] = useState({ name: skill.name, description: skill.description, instructions: skill.instructions, services: skill.services });
  const [picking, setPicking] = useState(false);
  const [busy, run] = useAction(onError);
  const edit = (change: Partial<typeof draft>) => setDraft(current => ({ ...current, ...change }));
  const name = slug(draft.name);
  const conflict = others.some(item => item.name === name && (item.source === "system" || item.owner === skill.owner));
  const changed = draft.name !== skill.name || draft.description !== skill.description || draft.instructions !== skill.instructions || draft.services.join() !== skill.services.join();
  const ready = !!name && !!draft.description.trim() && !!draft.instructions.trim() && !conflict && changed;
  const saving = useUnsavedEdits(skill.writable && changed);
  const readOnly = !skill.writable;
  return <>
    <Form className="skill-editor" action={readOnly ? undefined : t("Save")} ready={ready} onError={onError}
      submit={() => saving(async () => { await call("skillSave", { original: original || undefined, skill: { ...draft, name }, profile }); notify(t("Skill saved")); back(); })}>
      <Field label={t("Name")} data-testid="settings.skillName" value={draft.name} onChange={event => edit({ name: event.target.value })} readOnly={readOnly} maxLength={100} autoFocus={!original} spellCheck={false} placeholder={t("name")} />
      <p className="field-error" role="alert">{conflict && t("A skill named /%@ already exists.", name)}</p>
      <label className="picker-label">{t("Describe when this skill is useful.")}
        <textarea className="select" rows={2} data-testid="settings.skillDescription" value={draft.description} onChange={event => edit({ description: event.target.value })} readOnly={readOnly} placeholder={t("Description")} /></label>
      <label className="picker-label">{t("These instructions drop into the message box when you pick the skill in a conversation.")}
        <textarea className="select skill-instructions" aria-label={t("Instructions")} data-testid="settings.skillInstructions" value={draft.instructions} onChange={event => edit({ instructions: event.target.value })} readOnly={readOnly} spellCheck={false} /></label>
      <div className="picker-label">{t("Picking this skill auto-attaches these services to the conversation.")}
        <div className="skill-services">
          {draft.services.map(service => <RemovableChip key={service} text={service} icon={<Globe2 size={14} />} removeLabel={t("Remove %@", service)}
            onRemove={readOnly ? undefined : () => edit({ services: draft.services.filter(item => item !== service) })} />)}
          {!readOnly && <Chip data-testid="settings.skillAddService" onClick={() => setPicking(true)}><Plus size={14} />{t("Add Service")}</Chip>}
        </div>
      </div>
    </Form>
    {original && skill.source !== "system" && <Group>
      <Row text={t("Share")} icon={<Share size={18} />} testID={"settings.skillShare." + original} disabled={busy}
        onClick={() => void run(async () => { if (await call("skillExport", { name: original, profile })) notify(t("Skill package saved")); })} />
      {skill.source !== "profile" && <Row text={t("Customize")} detail={t("Makes a copy in My Skills that you can change.")} icon={<Pencil size={18} />} right={chevron} disabled={busy}
        onClick={() => void run(async () => { const copy = await call("skillCustomize", { name: original, profile }); push({ type: "skill", value: copy.name }); })} />}
      {!skill.local && !profile && <Row text={t("Add to Local Repository")} icon={<ArrowDownToLine size={18} />} disabled={busy}
        onClick={() => void run(async () => { await call("skillShare", { name: original }); notify(t("Added to Local Repository")); back(); })} />}
      {skill.writable && <Row text={t("Delete")} destructive icon={<Trash2 size={18} />} testID={"settings.skillDelete." + original} disabled={busy}
        onClick={() => void run(async () => { if (await call("skillRemove", { name: original, profile })) back(); })} />}
    </Group>}
    {picking && <SkillServicePicker selected={draft.services} onChange={services => edit({ services })} onClose={() => setPicking(false)} onError={onError} />}
  </>;
}

function SkillServicePicker({ selected, onChange, onClose, onError }: { selected: string[]; onChange: (services: string[]) => void; onClose: () => void; onError: Failure }) {
  const [services] = useLoad(() => call("services", undefined), [], onError);
  const [query, setQuery] = useState("");
  const rows = services?.map(service => ({ ...service, domain: service.kind === "device" ? service.id.replace(/^device:/, "ios:") : service.id.replace(/^[a-z]+:/, "") })).filter(service => matches(query, service.name, service.domain))
    .sort((a, b) => a.name.localeCompare(b.name));
  return <Sheet title={t("Services")} size="regular" onClose={onClose}>
    <SearchBox value={query} onChange={setQuery} label={t("Search services")} testID="settings.skillServices.search" />
    {!rows ? wait : rows.length ? <Group>{rows.map(service => {
      const picked = selected.includes(service.domain);
      return <Row key={service.id} text={service.name} detail={service.description || service.domain} icon={<ServiceAvatar icon={service.icon} size={22} id={service.id} />} testID={"settings.skillService." + service.domain}
        right={picked ? <Check size={17} className="tint" aria-label="Selected" /> : <span />} onClick={() => onChange(picked ? selected.filter(item => item !== service.domain) : [...selected, service.domain])} />;
    })}</Group> : <Empty text={t("No results for “%@”", query.trim())} />}
  </Sheet>;
}
