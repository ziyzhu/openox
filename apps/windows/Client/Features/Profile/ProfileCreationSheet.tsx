import { useState } from "react";
import { Folder } from "lucide-react";
import type { Snapshot } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { Field, Form, Group, Row, type Failure } from "../../UI/SettingsComponents";
import { TextButton } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

export function ProfileCreationSheet({ created, onError }: { created: (value: Snapshot) => void; onError: Failure }) {
  const [name, setName] = useState("");
  const [parent, setParent] = useState<string>();
  return <Form action={t("Create")} busyAction={t("Creating…")} ready={!!name.trim()} onError={onError} submit={async () => created(await call("profileCreate", { name, parent }))}>
    <Field label={t("Profile name")} data-testid="settings.profileCreate.name" autoFocus value={name} onChange={event => setName(event.target.value)} maxLength={120} required />
    <Group>
      <Row text={t("Save in")} icon={<Folder size={18} />} right={<span className="row-value" title={parent}>{parent ? parent.split(/[\\/]/).at(-1) : t("On this PC")}</span>} testID="settings.profileCreate.location"
        onClick={() => void call("profileParent", undefined).then(value => { if (value) setParent(value); }, onError)} />
    </Group>
    <div className="profile-default-location">{parent && <TextButton type="button" data-testid="settings.profileCreate.local" onClick={() => setParent(undefined)}>{t("Use the default location")}</TextButton>}</div>
  </Form>;
}
