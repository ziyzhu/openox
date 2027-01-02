import { useEffect, useState, type ComponentType } from "react";
import { Archive, AudioWaveform, File, FileText, Globe, Image as ImageIcon, PlayCircle, Table2, Video } from "lucide-react";
import type { FileItem, FilePreview } from "../../../Windows/Shared/contracts";
import { t } from "../../../Windows/Renderer/L10n";
import { call, readableBytes } from "../../OxClient";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Markdown } from "../Conversation/ConversationMarkdown";
import { fileTypeName } from "./FileComponents";
import { pdfCover } from "./FileScreen";
import { WebSnapshot } from "./WebSnapshot";

const maximumRows = 500;
const maximumColumns = 50;

export function tableRows(source: string, separator: string, limit = maximumRows, columnLimit = maximumColumns) {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let index = 0; index < source.length && rows.length < limit; index++) {
    const character = source[index]!;
    if (character === '"') {
      if (quoted && source[index + 1] === '"') { cell += '"'; index++; } else quoted = !quoted;
    } else if (!quoted && character === separator) { row.push(cell); cell = ""; }
    else if (!quoted && character === "\n") { rows.push([...row, cell]); row = []; cell = ""; }
    else if (character !== "\r") cell += character;
  }
  if (rows.length < limit && (cell || row.length)) rows.push([...row, cell]);
  const columns = Math.min(columnLimit, Math.max(1, ...rows.map(cells => cells.length)));
  return rows.map(cells => Array.from({ length: columns }, (_, index) => cells[index] ?? ""));
}

export function FileTable({ text, name }: { text: string; name: string }) {
  const [head, ...rows] = tableRows(text, /\.tsv$/i.test(name) ? "\t" : ",");
  if (!head) return <p className="empty-connection">{t("This file is empty.")}</p>;
  return <>
    <div className="file-table" tabIndex={0} role="region" aria-label={name} data-testid="files.preview.table">
      <table>
        <thead><tr>{head.map((cell, index) => <th key={index}>{cell}</th>)}</tr></thead>
        <tbody>{rows.map((row, at) => <tr key={at}>{row.map((cell, index) => <td key={index} data-number={/^[-+]?[$€£]?[\d.,]+%?$/.test(cell) || undefined}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
    {rows.length >= maximumRows - 1 && <p className="picker-help file-table-note">{t("Showing the first %lld rows.", maximumRows - 1)}</p>}
  </>;
}

const previewWidth = 240;
const previewHeight = 160;
const snapshotWidth = 480;
const snapshotHeight = 320;
const maximumTextCharacters = 2_000;
const maximumHTMLCharacters = 512 * 1024;
const maximumMediaSeconds = 5;
const previewRows = 5;
const previewColumns = 3;

export type FileCardFormat = "image" | "svg" | "pdf" | "markdown" | "text" | "table" | "spreadsheet" | "html" | "audio" | "video" | "archive" | "file";

export function fileCardFormat(file: FileItem): FileCardFormat {
  const name = file.name.toLowerCase(), kind = file.mime ?? "";
  if (/\.(?:md|markdown)$/.test(name)) return "markdown";
  if (/\.svg$/.test(name) || kind === "image/svg+xml") return "svg";
  if (kind.startsWith("video/")) return "video";
  if (kind.startsWith("audio/")) return "audio";
  if (/\.(?:csv|tsv)$/.test(name)) return "table";
  if (/\.(?:xlsx?|ods|numbers)$/.test(name)) return "spreadsheet";
  if (/\.(?:zip|tar|gz|7z|rar)$/.test(name) || /zip|archive/.test(kind)) return "archive";
  if (kind.startsWith("image/")) return "image";
  if (kind === "application/pdf") return "pdf";
  if (kind === "text/html") return "html";
  if (kind.startsWith("text/") || kind === "application/json") return "text";
  return "file";
}

const hasPreview = (format: FileCardFormat) => format !== "archive" && format !== "file";

export const fileCardSymbols: Record<FileCardFormat, ComponentType<{ size?: number; "aria-hidden"?: boolean }>> = {
  image: ImageIcon, svg: ImageIcon, pdf: FileText, markdown: FileText, text: FileText, table: Table2, spreadsheet: Table2, html: Globe, audio: AudioWaveform, video: Video, archive: Archive, file: File,
};

type FileCardContent =
  | { kind: "loading" }
  | { kind: "image"; url: string }
  | { kind: "text"; source: string }
  | { kind: "markdown"; source: string }
  | { kind: "table"; rows: string[][] }
  | { kind: "html"; source: string }
  | { kind: "media"; image?: string }
  | { kind: "fallback" };

type Loaded = { content: FileCardContent; detail?: string };

async function decoded(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return url;
}

async function textOf(read: FilePreview) {
  if (read.text !== undefined) return read.text;
  if (!read.url) throw new Error("File unavailable");
  return (await fetch(read.url)).text();
}

function mediaFrame(url: string, video: boolean) {
  return new Promise<{ image?: string; duration?: number }>((resolve, reject) => {
    const element = document.createElement(video ? "video" : "audio");
    const release = () => { clearTimeout(timeout); element.removeAttribute("src"); element.load(); };
    const timeout = setTimeout(() => { release(); reject(new Error("Media unavailable")); }, maximumMediaSeconds * 1000);
    element.crossOrigin = "anonymous";
    element.muted = true;
    element.preload = "auto";
    element.addEventListener("error", () => { release(); reject(new Error("Media unavailable")); });
    element.addEventListener(video ? "loadeddata" : "loadedmetadata", () => {
      const duration = Number.isFinite(element.duration) && element.duration >= 0 ? element.duration : undefined;
      let image: string | undefined;
      if (video && element instanceof HTMLVideoElement && element.videoWidth > 0) {
        const fit = Math.min(1, 720 / element.videoWidth, 480 / element.videoHeight);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(element.videoWidth * fit);
        canvas.height = Math.round(element.videoHeight * fit);
        canvas.getContext("2d")!.drawImage(element, 0, 0, canvas.width, canvas.height);
        image = canvas.toDataURL("image/jpeg", 0.85);
      }
      release();
      resolve({ image, duration });
    });
    element.src = url;
  });
}

const clock = (seconds: number) => Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");

async function loadFileCard(file: FileItem, format: FileCardFormat, profile?: string, known?: FilePreview): Promise<Loaded> {
  if (!hasPreview(format) || format === "spreadsheet") return { content: { kind: "fallback" } };
  const read = known ?? await call("fileRead", { path: file.path, profile, excerpt: true });
  switch (format) {
    case "text":
    case "markdown":
    case "table": {
      const source = (await textOf(read)).slice(0, maximumTextCharacters);
      if (format === "markdown") return { content: { kind: "markdown", source } };
      if (format === "table") return { content: { kind: "table", rows: tableRows(source, /\.tsv$/i.test(file.name) ? "\t" : ",", previewRows, previewColumns) } };
      return { content: { kind: "text", source } };
    }
    case "audio":
    case "video": {
      const { image, duration } = await mediaFrame(read.url!, format === "video");
      return { content: { kind: "media", image }, detail: duration === undefined ? undefined : clock(duration) };
    }
    case "html":
      return { content: { kind: "html", source: (await textOf(read)).slice(0, maximumHTMLCharacters) } };
    case "pdf": {
      const { image, pages } = await pdfCover(read.url!, snapshotWidth, snapshotHeight);
      return { content: { kind: "image", url: image }, detail: t("%lld pages", pages) };
    }
    default:
      return { content: { kind: "image", url: await decoded(read.url!) } };
  }
}

function FileCardPreview({ file, format, content, onFail }: { file: FileItem; format: FileCardFormat; content: FileCardContent; onFail: () => void }) {
  const Glyph = fileCardSymbols[format];
  const [snapshot, setSnapshot] = useState(false);
  useEffect(() => { setSnapshot(false); }, [content]);
  switch (content.kind) {
    case "loading": return <Cells size={16} animated />;
    case "image": return <img src={content.url} alt="" draggable={false} />;
    case "text": return <pre className="file-card-text">{content.source}</pre>;
    case "markdown": return <div className="file-card-markdown" data-testid={`file.card.preview.${file.path}`} inert><Markdown text={content.source} onFile={() => {}} onError={() => {}} /></div>;
    case "table": return <table className="file-card-table">
      <tbody>{content.rows.map((row, at) => <tr key={at} data-header={at === 0 || undefined}>{row.map((cell, index) => <td key={index}>{cell}</td>)}</tr>)}</tbody>
    </table>;
    case "html": return <>
      <WebSnapshot html={content.source} width={snapshotWidth} height={snapshotHeight} scale={previewWidth / snapshotWidth} onReady={() => setSnapshot(true)} onFail={onFail} />
      {!snapshot && <span className="file-card-wait"><Cells size={16} animated /></span>}
    </>;
    case "media": return <>
      {content.image && <img src={content.image} alt="" draggable={false} />}
      <span className="file-card-play">{format === "video" ? <PlayCircle size={32} aria-hidden /> : <AudioWaveform size={32} aria-hidden />}</span>
    </>;
    case "fallback": return <Glyph size={32} aria-hidden />;
  }
}

export function FileCardView({ file, footer = "details", title, description, badge, profile, preview }: {
  file: FileItem; footer?: "details" | "name"; title?: string; description?: string; badge?: string; profile?: string; preview?: FilePreview;
}) {
  const format = fileCardFormat(file);
  const Glyph = fileCardSymbols[format];
  const [content, setContent] = useState<FileCardContent>({ kind: "loading" });
  const [detail, setDetail] = useState<string>();
  useEffect(() => {
    let live = true;
    setContent({ kind: "loading" });
    setDetail(undefined);
    if (file.deleted) { setContent({ kind: "fallback" }); return; }
    void loadFileCard(file, format, profile, preview).then(loaded => {
      if (!live) return;
      setContent(loaded.content);
      setDetail(loaded.detail);
    }, () => { if (live) setContent({ kind: "fallback" }); });
    return () => { live = false; };
  }, [file.path, file.size, file.modified, file.deleted, profile]);
  const metadata = [fileTypeName(file.name), file.deleted ? t("Deleted file") : undefined, detail, file.deleted ? undefined : readableBytes(file.size)].filter(Boolean).join(" · ");
  return <div className="file-card-view" data-format={format} data-state={content.kind}>
    {hasPreview(format) && <div className="file-card-preview" aria-hidden="true" data-kind={content.kind} style={{ width: previewWidth, height: previewHeight }}>
      <FileCardPreview file={file} format={format} content={content} onFail={() => setContent({ kind: "fallback" })} />
    </div>}
    {footer === "name" ? <span className="file-card-name">{file.name}</span> : <div className="file-card-details">
      {badge !== undefined && <span className="file-card-badge">{badge}</span>}
      <b className="file-card-title"><Glyph size={16} aria-hidden />{title ?? file.name}</b>
      {title !== undefined && title !== file.name && <span className="file-card-caption">{file.name}</span>}
      <span className="file-card-caption file-card-metadata">{metadata}</span>
      {description !== undefined && <span className="file-card-description">{description}</span>}
    </div>}
  </div>;
}
