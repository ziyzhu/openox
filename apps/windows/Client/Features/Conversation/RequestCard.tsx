import { useEffect, useRef, useState } from "react";
import { ClipboardList, KeyRound, MessageCircleQuestion, Shield } from "lucide-react";
import type { Request } from "../../../Windows/Shared/contracts";
import { useAction, type Failure } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { ServiceControlView } from "../Services/ServiceControlView";
import { LivePageCard } from "../Services/LivePageCard";
import { UserInputRequestCard } from "./UserInputRequestCard";
import { t } from "../../../Windows/Renderer/L10n";


function affectedBy(args: unknown) {
  const { title, effect } = (args ?? {}) as { title?: unknown; effect?: unknown };
  return typeof title === "string" && typeof effect === "string" ? { title, effect } : undefined;
}

export function requestOutcome(request: Request) {
  switch (request.status) {
    case "Allow": return t("Allowed");
    case "Deny": return t("Denied");
    case "Cancel": return t("Cancelled");
    default: return request.status;
  }
}

function choiceLabel(answer: string) {
  switch (answer) {
    case "Allow": return t("Allow");
    case "Always allow": return t("Always allow");
    case "Deny": return t("Deny");
    case "Done": return t("Done");
    case "Cancel": return t("Cancel");
    default: return answer;
  }
}

export function RequestIcon({ request }: { request: Request }) {
  if (request.kind === "approval") return <Shield size={14} />;
  if (request.kind === "login") return <KeyRound size={14} />;
  return request.kind === "form" || request.form ? <ClipboardList size={14} /> : <MessageCircleQuestion size={14} />;
}

export function RequestAnswers({ request }: { request: Request }) {
  return !!request.answers?.length && <dl className="form-answers">{request.answers.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>;
}

export function RequestCard({ request, folding, respond, onError }: { request: Request; folding?: boolean; respond: (id: string, answer: string) => Promise<unknown>; onError: Failure }) {
  const [custom, setCustom] = useState("");
  const [pending, run] = useAction(onError);
  const answered = useRef(!!request.status);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    if (!request.status || answered.current) return;
    answered.current = true;
    setClosing(true);
    const timer = setTimeout(() => setClosing(false), 320);
    return () => clearTimeout(timer);
  }, [request.status]);
  const live = !request.status || closing;
  const onAnswer = (answer: string) => void run(() => respond(request.id, answer));
  if (request.login) return <ServiceControlView request={request} login={request.login} pending={pending} onAnswer={onAnswer} />;
  const callback = request.kind === "callback";
  const question = request.kind === "choice";
  const affected = affectedBy(request.args);
  const ready = request.optional || !!custom.trim();
  const answerField = <form className="field" onSubmit={event => { event.preventDefault(); if (ready) onAnswer(custom.trim()); }}>
    <input aria-label={callback ? t("Callback URL") : t("Your answer")} type={callback || request.kind === "secret" ? "password" : "text"}
      autoComplete="off" value={custom} onChange={event => setCustom(event.target.value)} placeholder={callback ? t("Callback URL") : t("Your answer")} />
    <Button type="submit" tone={ready && !pending ? "primary" : undefined} disabled={pending || !ready}>{t("Submit")}</Button>
  </form>;
  return <article className="decision" data-kind={request.kind === "form" || request.form ? "form" : request.kind} data-state={request.status ? "resolved" : "open"} data-folding={folding || undefined} aria-label={request.title} data-input-form={request.form ? request.id : undefined}>
    <div className="decision-strip">
      <RequestIcon request={request} />
      <b>{request.kind === "approval" ? t("Permission") : request.kind === "form" || request.form ? t("Form") : t("Decision")}</b>
      <span style={{ flex: 1 }} />
      {request.status && <span className="tag" data-tone="ok" data-fresh={closing || undefined}>{requestOutcome(request)}</span>}
    </div>
    <div className="decision-body">
      <h3>{request.title}</h3>
      {request.detail && <p className="why native-approval">{request.detail}</p>}
      {request.page && <LivePageCard conversation={request.conversation} page={request.page} live={!request.status} onError={onError} />}
      {affected && <p className="request-effect"><b>{affected.title}</b>{affected.effect}</p>}
      {request.args !== undefined && <details className="connection-help request-arguments" onToggle={event => event.currentTarget.closest(".decision")?.scrollIntoView({ block: "nearest" })}><summary>{t("View arguments")}</summary><pre className="prior">{JSON.stringify(request.args, null, 2)}</pre></details>}
      {!!request.status && <RequestAnswers request={request} />}
      <div className="decision-answer" inert={!!request.status}><div>
      {live && request.form && <UserInputRequestCard request={request} form={request.form} onAnswer={onAnswer} onError={onError} />}
      {live && !request.form && <>
        {question && !!request.choices?.length && <div className="question-options" role="group" aria-label={request.title}>
          {request.choices.map((answer, index) => <button key={answer + index} type="button" className="question-option" disabled={pending} onClick={() => onAnswer(answer)}>{answer}</button>)}
        </div>}
        {request.custom && (callback ? <details className="connection-help"><summary>{t("Paste callback URL")}</summary>{answerField}</details> : answerField)}
        <div className="card-actions">
          {!question && request.choices?.map((answer, index) => <Button key={answer + index} disabled={pending}
            tone={answer === "Allow" || request.kind === "handoff" && answer === "Done" ? "primary" : undefined} onClick={() => onAnswer(answer)}>{choiceLabel(answer)}</Button>)}
          {!request.choices?.includes("Deny") && <Button onClick={() => onAnswer("Cancel")}>{t("Cancel")}</Button>}
        </div>
      </>}
      </div></div>
    </div>
  </article>;
}
