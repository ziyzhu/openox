import { createContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ArrowDownToLine, ExternalLink, FolderOpen, Pencil, Trash2 } from "lucide-react";
import type { FileItem } from "../../../Windows/Shared/contracts";
import { isAgentDownload, opensInApp } from "../../../Windows/Shared/files";
import { call, readableBytes } from "../../OxClient";
import { chevron, Field, Form, type Failure, type Notify } from "../../UI/SettingsComponents";
import { Button, MenuItem, menuKeys, Modal } from "../../UI/Surfaces";
import { FileThumbnail } from "./FileThumbnail";
import { appLocale, t } from "../../../Windows/Renderer/L10n";

const typeNames = (): Record<string, string> => ({ md: "Markdown", markdown: "Markdown", html: "HTML", htm: "HTML", txt: t("Plain text"), rtf: "RTF", csv: "CSV", tsv: "TSV",
  json: "JSON", xml: "XML", svg: t("SVG image"), png: t("PNG image"), jpg: t("JPEG image"), jpeg: t("JPEG image"), webp: t("WebP image"), gif: t("GIF image"), heic: t("HEIC image"), pdf: "PDF",
  mp4: t("MPEG-4 movie"), mov: t("QuickTime movie"), webm: t("WebM movie"), mp3: t("MP3 audio"), m4a: t("M4A audio"), wav: t("WAV audio"), ogg: t("Ogg audio"), zip: t("ZIP archive"),
  doc: t("Word document"), docx: t("Word document"), xls: t("Excel workbook"), xlsx: t("Excel workbook"), ppt: t("PowerPoint presentation"), pptx: t("PowerPoint presentation") });

export const fileTypeName = (name: string) => {
  const suffix = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase();
  return suffix ? typeNames()[suffix] ?? t("%@ file", suffix.toUpperCase()) : t("File");
};

const metadata = (file: FileItem) => file.kind === "directory" ? undefined : file.deleted ? t("Deleted file")
  : [fileTypeName(file.name), readableBytes(file.size), file.modified && new Date(file.modified).toLocaleDateString(appLocale(), { dateStyle: "medium" })].filter(Boolean).join(" · ");

export const isOriginalFile = (path: string) => !isAgentDownload(path) && !/^\/?(?:repositories|artifacts|skills)\//.test(path) && !/^[a-f0-9-]{36}$/.test(path);
export const canMutateFile = (path: string) => isOriginalFile(path) && !/^\/?mounts\//.test(path);

export type OpenFileMenu = (event: MouseEvent, file: FileItem) => void;
export const FileMenuContext = createContext<OpenFileMenu | undefined>(undefined);

export function FileLibraryRow({ file, profile, detail, testID, onClick, onMenu }: { file: FileItem; profile?: string; detail?: string; testID: string; onClick: () => void; onMenu?: OpenFileMenu }) {
  const described = detail ?? metadata(file);
  return <button type="button" className="provider-row file-row" data-testid={testID} disabled={file.deleted} onClick={onClick}
    onContextMenu={event => { if (onMenu && file.kind === "file" && !file.deleted) onMenu(event, file); }}>
    <FileThumbnail file={file} profile={profile} /><span className="file-copy"><b>{file.name}</b>{described && <small>{described}</small>}</span>{!file.deleted && chevron}
  </button>;
}

export function FileRenameAlert({ file, profile, onDone, onRenamed, onError }: { file: FileItem; profile?: string; onDone: () => void; onRenamed: (path: string) => void; onError: Failure }) {
  const field = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(file.name);
  useEffect(() => { const stem = file.name.lastIndexOf("."); field.current?.setSelectionRange(0, stem > 0 ? stem : file.name.length); }, [file.name]);
  return <Modal className="confirm-dialog" aria-label={t("Rename File")} data-testid="files.rename" onDismiss={onDone} focus={field}>
    <div className="confirm-body">
      <h2>{t("Rename File")}</h2>
      <Form className="file-rename" action={t("Rename")} busyAction={t("Renaming…")} ready={!!name.trim() && name !== file.name} onError={onError}
        secondary={busy => <Button disabled={busy} data-testid="files.rename.cancel" onClick={onDone}>{t("Cancel")}</Button>}
        submit={async () => { const path = await call("fileRename", { path: file.path, name, profile }); onDone(); onRenamed(path); }}>
        <Field label={t("Name")} ref={field} value={name} maxLength={255} data-testid="files.rename.name" onChange={event => setName(event.target.value)} />
      </Form>
    </div>
  </Modal>;
}

export function useFileMenu({ profile, readOnly, onChanged, onError, notify }: { profile?: string; readOnly?: boolean; onChanged?: () => void; onError: Failure; notify: Notify }): [OpenFileMenu, ReactNode] {
  const [menu, setMenu] = useState<{ file: FileItem; x: number; y: number }>();
  const [renaming, setRenaming] = useState<FileItem>();
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const popover = element.current;
    if (!menu || !popover) return;
    popover.showPopover();
    const { width, height } = popover.getBoundingClientRect();
    popover.style.left = Math.max(12, Math.min(innerWidth - width - 12, menu.x)) + "px";
    popover.style.top = Math.max(12, Math.min(innerHeight - height - 12, menu.y)) + "px";
    popover.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menu]);
  const open: OpenFileMenu = (event, file) => {
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({ file, x: event.clientX || box.left + 24, y: event.clientY || box.top + 24 });
  };
  const close = () => element.current?.hidePopover();
  const items = menu && fileActions({ path: menu.file.path, name: menu.file.name, profile, readOnly, onError, notify, onRename: () => setRenaming(menu.file), onDeleted: () => onChanged?.() });
  return [open, <>
    {menu && <div key={menu.file.path + menu.x + ":" + menu.y} ref={element} popover="auto" role="menu" aria-label={menu.file.name} className="popover menu file-menu"
      onToggle={event => { if (event.newState === "closed") setMenu(undefined); }} onKeyDown={event => menuKeys(event, close)}>
      {items!.map(({ id, text, icon, destructive, run }) => <MenuItem key={id} text={text} icon={icon} destructive={destructive} data-testid={`files.${id}.${menu.file.path}`} onClick={() => { close(); run(); }} />)}
    </div>}
    {renaming && <FileRenameAlert file={renaming} profile={profile} onError={onError} onDone={() => setRenaming(undefined)} onRenamed={() => onChanged?.()} />}
  </>];
}

export function fileActions({ path, name, profile, readOnly, onError, notify, onRename, onDeleted }: {
  path: string; name: string; profile?: string; readOnly?: boolean; onError: Failure; notify: Notify; onRename: () => void; onDeleted: () => void;
}) {
  const original = isOriginalFile(path);
  const actions: { id: string; text: string; icon: ReactNode; destructive?: boolean; run: () => void }[] = [];
  if (original && opensInApp(name)) actions.push({ id: "open", text: t("Open in Default App"), icon: <ExternalLink size={18} />, run: () => void call("fileOpen", { path, profile }).catch(onError) });
  if (original) actions.push({ id: "reveal", text: t("Show in File Explorer"), icon: <FolderOpen size={18} />, run: () => void call("fileReveal", { path, profile }).catch(onError) });
  actions.push({ id: "share", text: t("Save a Copy"), icon: <ArrowDownToLine size={18} />, run: () => void call("fileSave", { path, profile }).then(done => { if (done) notify(t("File saved")); }, onError) });
  if (!readOnly && canMutateFile(path)) actions.push({ id: "rename", text: t("Rename"), icon: <Pencil size={18} />, run: onRename },
    { id: "delete", text: t("Delete"), icon: <Trash2 size={18} />, destructive: true, run: () => void call("fileRemove", { path, profile }).then(removed => { if (removed) onDeleted(); }, onError) });
  return actions;
}
