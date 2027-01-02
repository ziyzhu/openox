import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronRight, Folder, WifiOff } from "lucide-react";
import type { ConversationGitChange, ConversationGitDiff, ConversationGitStatus, ConversationRepository } from "../../../Windows/Shared/contracts";
import { parseDiff } from "../../../Platform/Models/DiffDocument";
import { call, errorText } from "../../OxClient";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Group, Row, Select, type Failure } from "../../UI/SettingsComponents";
import { DiffHunkBody } from "./DiffCodeBlockBody";
import { appLocale, t } from "../../../Windows/Renderer/L10n";

const refreshInterval = 3000;
type Load = { kind: "waiting" } | { kind: "live"; status: ConversationGitStatus } | { kind: "stale"; status?: ConversationGitStatus; message: string };
type Diff = { kind: "collapsed" } | { kind: "loading" } | { kind: "loaded"; value: ConversationGitDiff } | { kind: "failed"; message: string };

const missing = (error: unknown) => /no longer a git repository|hasn't used that repository/.test(errorText(error));
const failureMessage = (error: unknown) => errorText(error).includes("Method not found") ? t("Update ox on that computer to see live repository status.") : t("Can't reach that computer right now. Showing the last known status.");

export function displayPath(path: string) {
  const windows = /^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?:[\\/](.*))?$/.exec(path);
  if (windows) return windows[1] ? `~${path.includes("\\") ? "\\" : "/"}${windows[1]}` : "~";
  const parts = path.split("/");
  return parts.length > 3 && (parts[1] === "Users" || parts[1] === "home") ? ["~", ...parts.slice(3)].join("/") : path;
}

function shortRemote(remote: string) {
  const url = URL.parse(remote);
  return url ? url.pathname.replace(/^\/+|\/+$/g, "") || url.hostname : remote;
}

function changeTree(changes: ConversationGitChange[]) {
  const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  const groups = Map.groupBy(changes, change => change.path.split("/").slice(0, -1).join("/"));
  return [...groups.keys()].sort(compare).flatMap(folder => {
    const files = (groups.get(folder) ?? []).toSorted((a, b) => compare(a.path, b.path)).map(change => ({ change, depth: folder ? 1 : 0 }));
    return folder ? [{ folder }, ...files] : files;
  });
}

const statusLabel = (status: string) => ({ A: t("Added"), D: t("Deleted"), R: t("Renamed"), U: t("Conflict"), "?": t("New") })[status] ?? t("Modified");
const statusTone = (status: string) => status === "A" || status === "?" ? "info" : status === "D" || status === "U" ? "err" : "unk";

function ChangeRow({ id, root, change, depth }: { id: string; root: string; change: ConversationGitChange; depth: number }) {
  const [diff, setDiff] = useState<Diff>({ kind: "collapsed" });
  const request = useRef(0);
  const toggle = () => {
    const current = ++request.current;
    if (diff.kind !== "collapsed") { setDiff({ kind: "collapsed" }); return; }
    setDiff({ kind: "loading" });
    void call("conversationRepositoryDiff", { id, root, path: change.path }).then(
      value => { if (current === request.current) setDiff({ kind: "loaded", value }); },
      error => { if (current === request.current) setDiff({ kind: "failed", message: errorText(error) }); });
  };
  const lines = diff.kind === "loaded" ? parseDiff(diff.value.diff).files[0]?.hunks.flatMap(hunk => hunk.lines) ?? [] : [];
  const added = change.added ?? 0, deleted = change.deleted ?? 0;
  return <>
    <button type="button" className="provider-row git-change" style={{ paddingLeft: 12 + depth * 18 }} aria-expanded={diff.kind !== "collapsed"} data-testid={"conversation.gitRepository.change." + change.path} onClick={toggle}>
      <ChevronRight className="git-chevron" size={14} aria-hidden="true" />
      <span className="git-name ellipsis" title={change.path}>{change.path.split("/").at(-1)}</span>
      <span className="tag" data-tone={statusTone(change.status)}>{statusLabel(change.status)}</span>
      {added + deleted > 0 && <span className="diff-counts git-counts" aria-label={t("Added %lld, removed %lld", added, deleted)}>
        {added > 0 && <span data-kind="addition">+{added}</span>}{deleted > 0 && <span data-kind="deletion">−{deleted}</span>}</span>}
    </button>
    {diff.kind !== "collapsed" && <div className="git-diff">
      {diff.kind === "loading" ? <Cells size={15} animated /> : diff.kind === "failed" ? <p className="picker-help">{diff.message}</p> : <>
        {diff.value.binary ? <p className="picker-help">{t("Binary file changed")}</p> : !lines.length ? <p className="picker-help">{t("No text changes")}</p> : <div className="diff-hunks"><DiffHunkBody lines={lines} /></div>}
        {diff.value.truncated && <p className="picker-help">{t("Diff too large to show in full")}</p>}</>}
    </div>}
  </>;
}

const heading = (title: string, count: number) => <>{title}{count > 0 && <span className="git-count">{count.toLocaleString(appLocale())}</span>}</>;
const empty = (text: string) => <p className="picker-help git-empty">{text}</p>;

export function GitRepositorySheet({ id, root, repository, busy, onError, back }: { id: string; root: string; repository?: ConversationRepository; busy: boolean; onError: Failure; back: () => void }) {
  const [load, setLoad] = useState<Load>({ kind: "waiting" });
  const [switching, setSwitching] = useState<string>();
  const switchingNow = useRef<string>(undefined);
  switchingNow.current = switching;
  const switches = useRef(0);
  const leave = useRef(back);
  leave.current = back;
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const generation = switches.current;
        const status = await call("conversationRepositoryStatus", { id, root });
        if (live && !switchingNow.current && generation === switches.current) setLoad({ kind: "live", status });
      } catch (error) {
        if (!live) return;
        if (missing(error)) { leave.current(); return; }
        setLoad(current => ({ kind: "stale", status: current.kind === "waiting" ? undefined : current.status, message: failureMessage(error) }));
      }
      if (live) timer = setTimeout(() => void poll(), refreshInterval);
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [id, root]);
  const status = load.kind === "waiting" ? undefined : load.status;
  const branches = status?.branches ?? [];
  const switchBranch = (branch: string) => {
    if (switching || branch === status?.branch) return;
    setSwitching(branch);
    switches.current++;
    void call("conversationRepositorySwitch", { id, root, branch }).then(next => setLoad({ kind: "live", status: next }), onError).finally(() => { switches.current++; setSwitching(undefined); });
  };
  const rows = status ? changeTree(status.files) : [];
  return <div className="git-sheet" data-testid="conversation.gitRepository.sheet">
    <p className="picker-help git-state" role="status" data-testid="conversation.gitRepository.error">{load.kind === "stale" ? <><WifiOff size={14} aria-hidden="true" />{load.message}</> : "\u00a0"}</p>
    <Group>
      <Row text={t("Path")} right={<span className="row-value git-value" title={root}>{displayPath(root)}</span>} testID="conversation.gitRepository.path" />
      {repository?.remote && /^https?:\/\//.test(repository.remote) && <Row text={t("Link")} right={<span className="row-outbound git-value">{shortRemote(repository.remote)}<ArrowUpRight size={15} aria-hidden="true" /></span>}
        testID="conversation.gitRepository.remote" onClick={() => void call("openExternal", { url: repository.remote! }).catch(onError)} />}
      <Row text={t("Branch")} testID="conversation.gitRepository.branch" right={switching ? <Cells size={15} animated /> : <Select aria-label={t("Branch")} data-testid="conversation.gitRepository.branchMenu"
        disabled={!!switching || branches.length < 2 || busy} placeholder={status || repository?.summary ? t("Detached") : "—"} value={status?.branch ?? repository?.summary?.branch ?? ""}
        options={branches.map(branch => [branch, branch] as const)} onChange={event => switchBranch(event.target.value)} />} />
    </Group>
    {status ? <>
      <Group title={heading(t("Local Commits"), status.ahead)}>
        {status.commits.length ? status.commits.map((commit, index) => <Row key={commit.sha} text={commit.subject} testID={"conversation.gitRepository.commit." + commit.sha}
          detail={commit.date ? new Date(commit.date).toLocaleString(appLocale(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : undefined}
          right={index === 0 ? <span className="tag" data-tone="info" aria-label={t("Head commit")}>HEAD</span> : undefined} />)
          : empty(status.upstream ? t("Everything is pushed") : t("No upstream branch"))}
      </Group>
      <Group title={heading(t("Pending Changes"), status.changes)}>
        {rows.length ? <>
          {rows.map(row => "folder" in row ? <div className="git-folder" key={"d:" + row.folder}><Folder size={14} aria-hidden="true" /><span className="ellipsis" title={row.folder}>{row.folder}</span></div>
            : <ChangeRow key={"f:" + row.change.path} id={id} root={root} change={row.change} depth={row.depth} />)}
          {status.truncated && empty(t("%lld more not shown", status.changes - status.files.length))}</> : empty(t("No uncommitted changes"))}
      </Group>
    </> : <div className="panel-loading" role="status" aria-label={t("Loading")}><Cells animated size={22} /></div>}
  </div>;
}
