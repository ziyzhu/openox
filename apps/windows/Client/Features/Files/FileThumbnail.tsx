import { useEffect, useRef, useState } from "react";
import { File, FileQuestion, FileText, Film, Folder, Globe, Image, Music, Table2 } from "lucide-react";
import type { Attachment, FileItem } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { pdfThumbnail } from "./FileScreen";

const maximumThumbnails = 200;
const cache = new Map<string, string>();

const keep = (key: string, url: string) => {
  cache.set(key, url);
  if (cache.size > maximumThumbnails) cache.delete(cache.keys().next().value!);
};

function FileSymbol({ file }: { file: FileItem }) {
  const kind = file.mime ?? "";
  const Glyph = file.kind === "directory" ? Folder : file.deleted ? FileQuestion : kind.startsWith("image/") ? Image : kind.startsWith("video/") ? Film
    : kind.startsWith("audio/") ? Music : kind === "text/html" ? Globe : /\.(?:csv|tsv|xlsx?|ods)$/i.test(file.name) ? Table2 : /^text\/|json|pdf/.test(kind) ? FileText : File;
  return <Glyph size={20} aria-hidden="true" />;
}

async function thumbnail(file: FileItem, profile?: string) {
  const url = await call("fileThumbnail", { path: file.path, profile });
  if (url || file.mime !== "application/pdf") return url;
  const preview = await call("fileRead", { path: file.path, profile });
  return preview.url ? pdfThumbnail(preview.url, 156) : null;
}

async function attachmentThumbnail(file: Attachment) {
  if (/^image\/(?:png|jpe?g|gif|webp)$/.test(file.mime)) return call("attachmentPreview", { id: file.id });
  if (file.mime === "application/pdf") return pdfThumbnail(await call("attachmentPreview", { id: file.id }), 64);
  return file.mime.startsWith("video/") ? call("fileThumbnail", { path: file.id }) : null;
}

export function AttachmentThumbnail({ file }: { file: Attachment }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void attachmentThumbnail(file).then(value => { if (live) setUrl(value); }, () => undefined);
    return () => { live = false; };
  }, [file.id, file.mime]);
  return <span className="attachment-thumbnail" data-image={!!url || undefined}>{url ? <img src={url} alt="" /> : <FileSymbol file={{ path: file.id, name: file.name, kind: "file", mime: file.mime, size: file.size }} />}</span>;
}

export function FileThumbnail({ file, profile }: { file: FileItem; profile?: string }) {
  const visual = file.kind === "file" && !file.deleted && /^(?:image|video)\/|^application\/pdf$/.test(file.mime ?? "");
  const key = JSON.stringify([profile, file.path, file.modified, file.size]);
  const frame = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState(() => cache.get(key));
  useEffect(() => {
    const ready = cache.get(key);
    setUrl(ready);
    if (ready || !visual) return;
    let live = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void thumbnail(file, profile).then(value => {
        if (!value) return;
        keep(key, value);
        if (live) setUrl(value);
      }, () => undefined);
    }, { rootMargin: "200px" });
    observer.observe(frame.current!);
    return () => { live = false; observer.disconnect(); };
  }, [key, visual]);
  return <span className="file-thumbnail" data-image={!!url || undefined} ref={frame}>{url ? <img src={url} alt="" /> : <FileSymbol file={file} />}</span>;
}
