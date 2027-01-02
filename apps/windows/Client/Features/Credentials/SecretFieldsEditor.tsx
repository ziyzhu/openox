import type { SecretType } from "../../../Windows/Shared/contracts";
import { Field } from "../../UI/SettingsComponents";
import { t } from "../../../Windows/Renderer/L10n";

export const secretTypes = () => [["account", t("Login")], ["apiKey", t("API key")], ["token", t("Token")]] as const satisfies readonly (readonly [SecretType, string])[];
export const secretFields = (type: SecretType): readonly (readonly [string, string])[] => ({
  account: [["username", t("Username")], ["password", t("Password")]], apiKey: [["apiKey", t("API key")]], token: [["token", t("Token")]],
} as const)[type];
export const secretTitle = (type: SecretType) => secretTypes().find(([id]) => id === type)![1];

export function SecretTypedFieldsEditor({ type, values, onChange }: { type: SecretType; values: Record<string, string>; onChange: (values: Record<string, string>) => void }) {
  return <>{secretFields(type).map(([name, label]) => <Field key={name} label={label} name={name} required autoComplete="off" spellCheck={false}
    type={name === "username" ? "text" : "password"} data-testid={"secret-entry-field-" + name} value={values[name] ?? ""} onChange={event => onChange({ ...values, [name]: event.target.value })} />)}</>;
}
