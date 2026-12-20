import { ChevronRight } from "lucide-react";
import type { CSSProperties } from "react";
import type { DiffDocument, DiffFile, DiffLine } from "../../../Platform/Models/DiffDocument";
import { t } from "../../../Windows/Renderer/L10n";

function changeLabel(change: DiffFile["change"]) {
  switch (change) {
    case "modified": return undefined;
    case "added": return t("Added");
    case "deleted": return t("Deleted");
    case "renamed": return t("Renamed");
    case "binary": return t("Binary");
  }
}
const markers = { addition: "+", deletion: "−", context: " " };

export function DiffHunkBody({ lines }: { lines: DiffLine[] }) {
  const last = Math.max(0, ...lines.flatMap(line => [line.old ?? 0, line.new ?? 0]));
  return <div className="diff-lines" style={{ "--digits": String(last).length } as CSSProperties}>{lines.map((line, index) => <div key={index} data-kind={line.kind}>
    {last > 0 && <><i data-number={line.old ?? ""} aria-hidden="true" /><i data-number={line.new ?? ""} aria-hidden="true" /></>}
    <code data-marker={markers[line.kind]}>{line.text || "\u200b"}</code>
  </div>)}</div>;
}

const count = (file: DiffFile, kind: DiffLine["kind"]) => file.hunks.reduce((total, hunk) => total + hunk.lines.filter(line => line.kind === kind).length, 0);

function DiffFileSection({ file, testID }: { file: DiffFile; testID: string }) {
  const additions = count(file, "addition"), deletions = count(file, "deletion");
  return <details className="diff-file" open>
    <summary data-testid={testID}>
      <ChevronRight size={14} aria-hidden="true" />
      <span className="diff-path"><span className="ellipsis" title={file.newPath ?? file.oldPath}>{file.newPath ?? file.oldPath ?? t("File")}</span>
        {file.change === "renamed" && file.oldPath && <small className="ellipsis" title={file.oldPath}>{file.oldPath}</small>}</span>
      {changeLabel(file.change) && <small>{changeLabel(file.change)}</small>}
      {additions + deletions > 0 && <span className="diff-counts" aria-label={t("Added %lld, removed %lld", additions, deletions)}>
        {additions > 0 && <span data-kind="addition">+{additions}</span>}{deletions > 0 && <span data-kind="deletion">−{deletions}</span>}</span>}
    </summary>
    {file.change === "binary" ? <p>{t("Binary file changed")}</p> : !file.hunks.some(hunk => hunk.lines.length) ? <p>{t("No text changes")}</p>
      : <div className="diff-hunks">{file.hunks.filter(hunk => hunk.lines.length).map(hunk => <DiffHunkBody key={hunk.id} lines={hunk.lines} />)}</div>}
  </details>;
}

export function DiffCodeBlockBody({ document, testID }: { document: DiffDocument; testID: string }) {
  if (!document.files.length) return <div className="diff-hunks"><DiffHunkBody lines={document.lines} /></div>;
  return <>{document.files.map(file => <DiffFileSection key={file.id} file={file} testID={`${testID}.file.${file.id}`} />)}</>;
}
