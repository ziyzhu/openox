import { useState } from "react";
import { CalendarClock, Plus, Trash2 } from "lucide-react";
import type { Schedule, ScheduleRecurrence } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { useLoad, wait, chevron, Field, Form, Group, Row, row, Select, Switch, Empty, type Failure, type Notify, type Navigate } from "../../UI/SettingsComponents";
import { appLocale, t } from "../../../Windows/Renderer/L10n";

export function Schedules({ push, onError }: { push: Navigate; onError: Failure }) {
  const [result] = useLoad(() => call("schedules", undefined), [], onError);
  const records = result?.items;
  return <>
    <Group>{row(t("New Schedule"), <Plus size={18} />, () => push({ type: "schedule" }))}</Group>
    {result?.migrationWarning && <p role="status" className="picker-help">{result.migrationWarning}</p>}
    {!records ? wait : records.length ? <Group>{records.map(item => <Row key={item.id} text={item.name} detail={item.enabled && item.next !== undefined ? new Date(item.next).toLocaleString(appLocale()) : item.status || t("Paused")}
      icon={<CalendarClock size={18} />} onClick={() => push({ type: "schedule", value: item.id })} right={chevron} />)}</Group> : <Empty text={t("No schedules yet")} />}
  </>;
}

export function ScheduleForm({ id, back, onError, notify, open }: { id?: string; back: () => void; onError: Failure; notify: Notify; open: (id: string) => void }) {
  const [value] = useLoad(async () => id ? (await call("schedules", undefined)).items.find(item => item.id === id) ?? null : null, [id], onError);
  if (value === undefined) return wait;
  if (id && !value) return <Empty text={t("Schedule unavailable")} />;
  if (value?.readOnly) return <Group footer={t("Open this schedule in Ox on an Apple device to edit it or run it with its full settings.")}>
    <Row text={value.name} detail={value.prompt} />
  </Group>;
  return <ScheduleEditor value={value} back={back} onError={onError} notify={notify} open={open} />;
}

export function ScheduleEditor({ value, back, onError, notify, open }: { value: Schedule | null; back: () => void; onError: Failure; notify: Notify; open: (id: string) => void }) {
  const id = value?.id;
  const recurrence = value?.recurrence;
  const [frequency, setFrequency] = useState<ScheduleRecurrence["type"]>(recurrence?.type ?? "once");
  const [hasDeadline, setHasDeadline] = useState(value?.deadline !== undefined);
  const calendar = recurrence?.type === "daily" || recurrence?.type === "weekly" ? recurrence : undefined;
  const defaultTimeZone = calendar?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const weekdays = [t("Sunday"), t("Monday"), t("Tuesday"), t("Wednesday"), t("Thursday"), t("Friday"), t("Saturday")];
  const local = (time: number) => new Date(time - new Date(time).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  const save = async (field: (name: string) => string) => {
    let repeat: ScheduleRecurrence;
    if (frequency === "once") repeat = { type: "once", fireAt: new Date(field("next")).toISOString() };
    else if (frequency === "interval") repeat = { type: "interval", seconds: Number(field("interval")) };
    else {
      const [hour, minute] = field("time").split(":").map(Number) as [number, number];
      const clock = { hour, minute, timeZone: field("timeZone").trim() };
      repeat = frequency === "daily" ? { type: "daily", ...clock } : { type: "weekly", ...clock, weekday: Number(field("weekday")) };
    }
    await call("scheduleSave", { schedule: { id: id ?? "", name: field("name"), prompt: field("prompt"), recurrence: repeat, condition: field("condition").trim(),
      deadline: hasDeadline ? new Date(field("deadline")).valueOf() : undefined, enabled: field("enabled") === "on", model: value?.model } });
    notify(t("Schedule saved"));
    back();
  };

  return <>
    <Form action={t("Save Schedule")} onError={onError} submit={save}>
      <Field label={t("Name")} name="name" defaultValue={value?.name} maxLength={500} required />
      <Field label={t("Prompt")}><textarea className="select" required name="prompt" defaultValue={value?.prompt} maxLength={10000} /></Field>
      <Field label={t("Repeat")}><Select name="frequency" value={frequency} onChange={event => setFrequency(event.target.value as ScheduleRecurrence["type"])}
        options={[["once", t("Once")], ["interval", t("Interval")], ["daily", t("Daily")], ["weekly", t("Weekly")]]} /></Field>
      {frequency === "once" && <Field label={t("Run at")} type="datetime-local" name="next" defaultValue={local(Math.max(Date.now() + 60000, value?.next ?? Date.now() + 3600000))} required />}
      {frequency === "interval" && <Field label={t("Every (seconds)")} type="number" name="interval" defaultValue={recurrence?.type === "interval" ? recurrence.seconds : 3600} min={30} max={31536000} required />}
      {(frequency === "daily" || frequency === "weekly") && <>
        {frequency === "weekly" && <Field label={t("Day")}><Select name="weekday" defaultValue={calendar?.type === "weekly" ? calendar.weekday : new Date().getDay() + 1}
          options={weekdays.map((day, index) => [index + 1, day])} /></Field>}
        <Field label={t("Run at")} type="time" name="time" defaultValue={calendar ? [calendar.hour, calendar.minute].map(part => String(part).padStart(2, "0")).join(":") : "09:00"} required />
        <Field label={t("Time zone")} name="timeZone" defaultValue={defaultTimeZone} list="schedule-time-zones" required />
        <datalist id="schedule-time-zones"><option value="UTC" />{Intl.supportedValuesOf("timeZone").map(zone => <option key={zone} value={zone} />)}</datalist>
      </>}
      {frequency !== "once" && <Field label={t("Stop when (optional)")}><textarea className="select" name="condition" defaultValue={value?.condition} maxLength={10000} /></Field>}
      <Switch label={t("Deadline")} checked={hasDeadline} onChange={event => setHasDeadline(event.target.checked)}>{t("Deadline")}</Switch>
      {hasDeadline && <Field label={t("Stop after")} type="datetime-local" name="deadline" defaultValue={local(value?.deadline ?? Date.now() + 86400000)} required />}
      <Switch label={t("Enabled")} name="enabled" defaultChecked={value?.enabled ?? true}>{t("Enabled")}</Switch>
    </Form>
    {id && <Group title={t("Actions")}>{row(t("Run Now"), <CalendarClock size={18} />, () => void call("scheduleRun", { id }).then(item => open(item.id), onError))}
      <Row text={t("Delete Schedule")} destructive icon={<Trash2 size={18} />} onClick={() => void call("scheduleRemove", { id }).then(back, onError)} /></Group>}
  </>;
}
