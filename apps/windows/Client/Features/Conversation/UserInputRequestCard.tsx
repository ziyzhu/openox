import { ArrowUpRight } from "lucide-react";
import type { Request, UserForm } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { Field, Form, type Failure } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

const completion = ({ contentType, kind }: UserForm["fields"][number]) => contentType === "oneTimeCode" || kind === "code" ? "one-time-code"
  : contentType === "password" ? "current-password" : contentType === "username" ? "username" : "off";

export function UserInputRequestCard({ request, form, onAnswer, onError }: { request: Request; form: UserForm; onAnswer: (answer: string) => void; onError: Failure }) {
  return <Form action={t("Submit")} busyAction={t("Submitting…")} onError={onError} secondary={busy => <Button disabled={busy} onClick={() => onAnswer("Cancel")}>{t("Cancel")}</Button>}
    submit={async (field, element) => {
      await call("respondForm", { id: request.id, fields: Object.fromEntries(form.fields.map(({ name }) => [name, field(name)])) });
      element.reset();
    }}>
    {form.fields.map(field => <Field key={field.name} label={field.label} name={field.name} defaultValue={field.prefill ?? ""}
      type={field.kind === "secure" ? "password" : "text"} required autoComplete={completion(field)} />)}
    {form.link && <Button onClick={() => void call("openExternal", { url: form.link!.url }).catch(onError)}>{form.link.label}<ArrowUpRight size={15} /></Button>}
    {form.services?.map(service => <p className="prior" key={`${service.name}:${service.destination}:${service.saved}`}>
      {service.fields?.length ? service.fields.join(", ") + " · " : ""}{service.saved ? t("Saved for %@", service.name) : t("Shared for this turn with %@", service.name)}<br />{service.destination}
    </p>)}
  </Form>;
}
