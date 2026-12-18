import type { Request, ServiceLogin } from "../../../Windows/Shared/contracts";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Button } from "../../UI/Surfaces";
import { ServiceAvatar } from "./ServiceAvatar";
import { t } from "../../../Windows/Renderer/L10n";

const message = ({ mcp }: ServiceLogin, status?: string) => status ?? (mcp ? t("Authorize to continue") : t("Log in to continue"));

export function ServiceControlView({ request, login, pending, onAnswer }: { request: Request; login: ServiceLogin; pending: boolean; onAnswer: (answer: string) => void }) {
  const working = login.working || pending;
  return <article className="decision service-control" data-kind="login" data-state={request.status ? "resolved" : "open"} aria-label={request.title}>
    <ServiceAvatar icon={login.icon} size={34} />
    <div className="service-control-text"><b className="ellipsis">{request.title}</b><small>{message(login, request.status)}</small></div>
    <div className="service-control-actions" inert={!!request.status} data-hidden={!!request.status || undefined}>
      <Button data-testid={`conversation.attach.loginDismiss.${login.domain}`} data-hidden={working || undefined} inert={working} onClick={() => onAnswer("Cancel")}>{t("Dismiss")}</Button>
      <Button tone="primary" data-testid={`conversation.attach.${working ? "loginProgress" : "login"}.${login.domain}`} disabled={working}
        aria-label={working ? t("Logging in…") : undefined} onClick={() => onAnswer("Log in")}>{working ? <Cells size={16} animated /> : t("Log in")}</Button>
    </div>
  </article>;
}
