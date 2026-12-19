import { Log, errorText } from "../../Diagnostics/Logging";
import type { BackgroundJob } from "../../Windows/Shared/contracts";
import type { Services } from "../Services/ServiceManager";
import { WebExecutionLimits } from "../Services/Web/WebFunctions";
import type { OxFunctionCall, OxFunctionHandlers } from "../VM/OxFunctionBridge";
import { OxFunctionError } from "../VM/OxFunctionError";
import type { VirtualMachineLog } from "../VM/VirtualMachine";
import type { JSONObject } from "../Durable/DurableRuntime";

export const BackgroundLimits = {
  maxOutputBytes: 16 * 1024,
  maxErrorLength: 4_000,
  maxRunSeconds: 30 * 60,
};
export const followUpEntryKind = "ox.background.followUp";

export type BackgroundRun = { jobID: string; purpose: string; source: string };
export type BackgroundOutcome = { status: "succeeded" | "failed"; output: string; truncated: boolean; error?: string };
export type BackgroundRequest = { purpose: string; source: string; schedule: string };
export type ScheduledBackground = { jobId: string; runAt: number; repeat: string | null; until: number | null };
type BackgroundRoute = { conversationID: number; command<T>(value: JSONObject): Promise<T> };
type StoredJob = { jobId: string; purpose: string; status: BackgroundJob["status"]; runAt: number; endedAt: number | null;
  output: string | null; error: string | null; truncated: boolean; awaitingDelivery: boolean; requestId: string; repeat: string | null };

const finished = new Set<BackgroundJob["status"]>(["succeeded", "failed", "interrupted", "cancelled"]);

export class BackgroundExecutions {
  private jobs: StoredJob[] = [];
  private readonly delivered = new Map<string, string>();
  private refreshing?: Promise<void>;
  private refreshAgain = false;

  constructor(private readonly conversation: string, private readonly route: () => Promise<BackgroundRoute>,
    private readonly refreshed: (changed: boolean) => void) {}

  get activeJobs(): BackgroundJob[] {
    return this.jobs.filter(job => !finished.has(job.status)).map(({ jobId, purpose, status, runAt, output, error, truncated, repeat }) =>
      ({ id: jobId, purpose, status, runAt, truncated, ...repeat ? { repeat } : {}, ...output ? { output } : {}, ...error ? { error } : {} }));
  }

  get pendingDelivery() {
    return this.jobs.filter(job => job.awaitingDelivery && this.delivered.get(job.jobId) !== job.requestId)
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))[0];
  }

  markDelivered(jobID: string, requestID: string) { this.delivered.set(jobID, requestID); }

  async schedule(job: BackgroundRequest) {
    const { conversationID, command } = await this.route();
    const scheduled = await command<ScheduledBackground>({ action: "backgroundSchedule", conversationID, ...job });
    Log.session.info(`BackgroundExecutions.schedule conversation=${this.conversation} job=${scheduled.jobId} runAt=${scheduled.runAt}`);
    void this.refresh();
    return scheduled;
  }

  async cancel(jobID: string) {
    const { conversationID, command } = await this.route();
    const { cancelled } = await command<{ cancelled: boolean }>({ action: "backgroundCancel", conversationID, jobId: jobID });
    Log.session.info(`BackgroundExecutions.cancel conversation=${this.conversation} job=${jobID} cancelled=${cancelled}`);
    await this.refresh();
  }

  refresh(): Promise<void> {
    if (this.refreshing) { this.refreshAgain = true; return this.refreshing; }
    this.refreshing = this.load().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async load() {
    const before = JSON.stringify(this.jobs);
    do {
      this.refreshAgain = false;
      try {
        const { conversationID, command } = await this.route();
        this.jobs = (await command<{ jobs: StoredJob[] }>({ action: "backgroundList", conversationID })).jobs;
      } catch (error) {
        Log.session.error(`BackgroundExecutions.refresh failed conversation=${this.conversation} error=${errorText(error)}`);
      }
    } while (this.refreshAgain);
    this.refreshed(JSON.stringify(this.jobs) !== before);
  }
}

const fileOperations: Record<string, string> = { "ox.fs.stat": "stat", "ox.fs.list": "list", "ox.fs.read": "read", "ox.fs.write": "write",
  "ox.fs.edit": "edit", "ox.fs.mkdir": "mkdir", "ox.fs.glob": "glob", "ox.fs.grep": "grep" };

export class BackgroundExecutionBridge {
  private fetches = 0;

  constructor(private readonly handlers: OxFunctionHandlers, private readonly services: Services, private readonly base: Omit<OxFunctionCall, "signal">) {}

  async call(name: string, options: unknown, signal: AbortSignal) {
    const handler = this.handlers[name];
    const operation = fileOperations[name];
    if (!handler || !operation && name !== "ox.web.fetch") {
      throw new OxFunctionError("permission_denied", `${name} is unavailable in background executions.`,
        "Background runs may compute, fetch public resources, and use this conversation's working folder. Report the result and let the conversation take any other step.");
    }
    this.requireAllowed(name);
    const call = { ...this.base, signal };
    const fields = options && typeof options === "object" && !Array.isArray(options) ? options as Record<string, unknown> : {};
    if (operation) await this.requireWorkingFolder(operation, fields);
    else if (this.fetches++ >= WebExecutionLimits.maxFetches) throw new Error("ox.web.fetch: one background execution may fetch at most eight resources");
    Log.session.info(`BackgroundExecution.call conversation=${call.conversation} job=${call.callID} name=${name}`);
    return handler(fields, call);
  }

  private requireAllowed(action: string) {
    const { policy } = this.services.builtInPolicy(action).resolved;
    if (policy === "block") throw new OxFunctionError("permission_denied", `${action}: the user blocked this Action in Settings.`, "Do not bypass the policy.");
    if (policy === "ask") {
      throw new OxFunctionError("permission_denied", `${action} needs approval, which background executions cannot request.`,
        "Run this step in the conversation instead, where the user can approve it.");
    }
  }

  private async requireWorkingFolder(operation: string, args: Record<string, unknown>) {
    const { profile, reference } = this.base;
    const validated = await profile.command<{ path?: unknown } | null>({ action: "filesystemValidate", operation, arguments: args,
      profileID: reference.profileID, conversationID: reference.conversationID });
    const folder = `conversations/${reference.conversationID}`;
    const path = validated?.path;
    if (typeof path !== "string") throw new Error("Invalid agent filesystem request");
    if (path !== folder && !path.startsWith(folder + "/")) {
      throw new OxFunctionError("permission_denied", `Background executions can only use this conversation's working folder (${folder}).`, "Use paths relative to the working folder.");
    }
  }
}

export function backgroundOutcome(logs: readonly VirtualMachineLog[], returned?: string, error?: string): BackgroundOutcome {
  const text = [...logs.map(log => log.level === "log" ? log.message : `[${log.level}] ${log.message}`), ...returned === undefined ? [] : [returned]].join("\n");
  const bytes = Buffer.from(text);
  const truncated = bytes.byteLength > BackgroundLimits.maxOutputBytes;
  const output = truncated ? bytes.subarray(0, BackgroundLimits.maxOutputBytes).toString().replace(/�+$/u, "") : text;
  return error === undefined ? { status: "succeeded", output, truncated } : { status: "failed", output, truncated, error: error.slice(0, BackgroundLimits.maxErrorLength) };
}
