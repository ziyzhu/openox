import { FileText, ListCollapse, MessagesSquare } from "lucide-react";
import type { ConversationImport } from "../../../Windows/Shared/contracts";
import { call, readableBytes } from "../../OxClient";
import { useAction, Group, Row, type Failure } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

export function ConversationImportView({ proposal, back, done, onError }: { proposal: ConversationImport; back: () => void; done: (id: string) => void; onError: Failure }) {
  const [busy, run] = useAction(onError);
  return <>
    <div className="service-heading" data-testid="conversationImport.preview"><span className="service-avatar"><MessagesSquare /></span><h3>{proposal.title}</h3><p>{t("%lld messages", proposal.messages)}</p></div>
    <Group>
      <Row text={t("%lld files · %@", proposal.files, readableBytes(proposal.bytes))} icon={<FileText size={18} />} />
      {proposal.compacted && <Row text={t("Includes compacted context")} detail={t("Compacted context can contain details that aren't visible in the conversation.")} icon={<ListCollapse size={18} />} />}
    </Group>
    {proposal.services.length > 0 && <Group title={t("Referenced services")} footer={t("Services won't be attached automatically.")}><Row text={proposal.services.join(", ")} /></Group>}
    <div className="fields"><div className="card-actions">
      <Button tone="primary" data-testid="conversationImport.add" busy={busy && t("Adding…")} disabled={busy} onClick={() => void run(async () => done((await call("conversationImportConfirm", { token: proposal.token })).id))}>{t("Add Conversation")}</Button>
      <Button data-testid="conversationImport.cancel" disabled={busy} onClick={back}>{t("Cancel")}</Button>
    </div></div>
  </>;
}
