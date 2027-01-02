export type AgentModelReference = { provider: string; id: string };

export type RemoteGitSummary = { branch?: string; ahead: number; behind: number; changes: number; checkedAt: string };

export type RemoteGitRepository = { root: string; name: string; remote?: string; summary?: RemoteGitSummary };

export type RemoteAgentBinding = {
  endpoint: string;
  conversationID?: string;
  model?: AgentModelReference;
  thinkingLevel?: string;
  folder?: string;
  cwd?: string;
  lastSeq?: number;
  detached?: boolean;
  repositories?: RemoteGitRepository[];
};

export type RemoteGitChange = { path: string; status: string; added?: number; deleted?: number };

export type RemoteGitStatus = {
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  changes: number;
  commits: { sha: string; subject: string; date?: string }[];
  files: RemoteGitChange[];
  truncated: boolean;
  checkedAt: string;
  branches?: string[];
};

export type RemoteGitCommitFiles = { body: string; files: RemoteGitChange[]; truncated: boolean };

export type RemoteGitDiff = { diff: string; binary: boolean; truncated: boolean };

export function remoteGitSummary(status: Pick<RemoteGitStatus, "branch" | "ahead" | "behind" | "changes" | "checkedAt">): RemoteGitSummary {
  return { branch: status.branch, ahead: status.ahead, behind: status.behind, changes: status.changes, checkedAt: status.checkedAt };
}

export function decodeRemoteGitStatus(value: unknown): RemoteGitStatus {
  const fields = value as Partial<RemoteGitStatus> | null;
  if (!fields || typeof fields !== "object" || typeof fields.ahead !== "number" || typeof fields.behind !== "number" || typeof fields.changes !== "number" ||
    !Array.isArray(fields.commits) || !Array.isArray(fields.files) || typeof fields.checkedAt !== "string") throw new Error("The agent returned an invalid repository status");
  return { ...fields, truncated: fields.truncated === true } as RemoteGitStatus;
}

export function decodeRemoteGitRepository(value: unknown): RemoteGitRepository {
  const fields = value as Partial<RemoteGitRepository> | null;
  if (!fields || typeof fields.root !== "string" || typeof fields.name !== "string") throw new Error("The agent returned an invalid repository");
  const summary = fields.summary;
  return { root: fields.root, name: fields.name, ...typeof fields.remote === "string" ? { remote: fields.remote } : {},
    ...summary && typeof summary.ahead === "number" && typeof summary.behind === "number" && typeof summary.changes === "number" && typeof summary.checkedAt === "string"
      ? { summary: { ...typeof summary.branch === "string" ? { branch: summary.branch } : {}, ahead: summary.ahead, behind: summary.behind, changes: summary.changes, checkedAt: summary.checkedAt } } : {} };
}

export function remoteAgentBinding(metadata: Record<string, unknown> | undefined): RemoteAgentBinding | undefined {
  const value = metadata?.remoteAgent as Partial<RemoteAgentBinding> | null | undefined;
  if (!value || typeof value !== "object" || typeof value.endpoint !== "string") return;
  return value as RemoteAgentBinding;
}
