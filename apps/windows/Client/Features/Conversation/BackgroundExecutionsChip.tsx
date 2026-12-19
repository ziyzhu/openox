import { CircleAlert, CircleCheck, CircleEllipsis, CircleStop, CircleX, Clock, Inbox, Timer } from "lucide-react";
import type { BackgroundJob } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { RemovableChip } from "../../UI/Chip";
import { Empty, Group, type Failure } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { appLocale, t } from "../../../Windows/Renderer/L10n";

export function BackgroundExecutionsChip({ jobs, onOpen }: { jobs: readonly BackgroundJob[]; onOpen: () => void }) {
  return <RemovableChip icon={<Timer size={14} />} text={t("Executions")} count={jobs.length} aria-label={jobs.length === 1 ? t("1 execution") : t("%lld executions", jobs.length)}
    data-testid="conversation.backgroundExecutions" onClick={onOpen} />;
}

const symbols = { scheduled: Clock, running: CircleEllipsis, delivering: Inbox, succeeded: CircleCheck, failed: CircleX, interrupted: CircleAlert, cancelled: CircleStop };

function statusText(job: BackgroundJob) {
  switch (job.status) {
    case "scheduled": {
      const runAt = new Date(job.runAt);
      const today = runAt.toDateString() === new Date().toDateString();
      return t("Scheduled for %@", runAt.toLocaleString(appLocale(), today ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" }));
    }
    case "running": return t("Running…");
    case "delivering": return t("Waiting to report back");
    case "succeeded": return t("Done");
    case "failed": return t("Failed");
    case "interrupted": return t("Interrupted; not retried");
    case "cancelled": return t("Cancelled");
  }
}

function BackgroundExecutionRow({ conversation, job, onError }: { conversation: string; job: BackgroundJob; onError: Failure }) {
  const Symbol = symbols[job.status];
  const cancellable = job.status === "scheduled" || job.status === "running" || (job.status === "delivering" && job.repeat !== undefined);
  return <div className="execution-row" data-testid={"conversation.backgroundExecutions.item." + job.id}>
    <div className="execution-head">
      <Symbol size={18} aria-hidden="true" />
      <span><b>{job.purpose}</b><small>{statusText(job)}</small></span>
      {cancellable && <Button small aria-label={t("Cancel %@", job.purpose)} data-testid={"conversation.backgroundExecutions.cancel." + job.id}
        onClick={() => void call("backgroundCancel", { id: conversation, job: job.id }).catch(onError)}>{t("Cancel")}</Button>}
    </div>
    {job.error && job.status !== "succeeded" && job.status !== "cancelled" && <p className="execution-error">{job.error}</p>}
    {job.output && <pre className="step-output execution-output">{job.output}</pre>}
    {job.output && job.truncated && <small>{t("Output truncated")}</small>}
  </div>;
}

export function BackgroundExecutionsSheet({ conversation, jobs, onError }: { conversation: string; jobs: readonly BackgroundJob[]; onError: Failure }) {
  return <div data-testid="conversation.backgroundExecutions.sheet">
    {jobs.length ? <Group>{jobs.map(job => <BackgroundExecutionRow key={job.id} conversation={conversation} job={job} onError={onError} />)}</Group> : <Empty text={t("No executions")} />}
  </div>;
}
