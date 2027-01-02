import { BookOpen, Globe2, ShieldCheck } from "lucide-react";
import type { SkillImport } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { useAction, Group, Row, type Failure, type Notify } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

export function SkillImportView({ proposal, back, done, onError, notify }: { proposal: SkillImport; back: () => void; done: (name: string) => void; onError: Failure; notify: Notify }) {
  const [busy, run] = useAction(onError);
  const install = (resolution: "add" | "replace" | "copy") => void run(async () => {
    const { name } = await call("skillImportConfirm", { token: proposal.token, resolution });
    notify(t("/%@ added", name));
    done(name);
  });
  return <>
    <div className="service-heading" data-testid="skillImport.preview"><span className="service-avatar"><BookOpen /></span><h3>/{proposal.name}</h3><p>{proposal.description}</p></div>
    <Group title={t("Requested services")}>
      {proposal.services.length ? proposal.services.map(service => <Row key={service} text={service} icon={<Globe2 size={18} />} />) : <Row text={t("No services requested")} icon={<ShieldCheck size={18} />} />}
    </Group>
    <div className="fields">
      {proposal.exists && <p className="field-error">{t("A skill named /%@ already exists.", proposal.name)}</p>}
      <div className="card-actions">
        {proposal.exists ? <>
          <Button tone="danger" data-testid="skillImport.replace" disabled={busy} onClick={() => install("replace")}>{t("Replace Skill")}</Button>
          <Button data-testid="skillImport.copy" disabled={busy} onClick={() => install("copy")}>{t("Save a Copy")}</Button>
        </> : <Button tone="primary" data-testid="skillImport.add" busy={busy && t("Adding…")} disabled={busy} onClick={() => install("add")}>{t("Add Skill")}</Button>}
        <Button data-testid="skillImport.cancel" disabled={busy} onClick={back}>{t("Cancel")}</Button>
      </div>
    </div>
  </>;
}
