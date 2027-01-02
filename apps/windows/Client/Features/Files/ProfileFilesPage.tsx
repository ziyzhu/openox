import { useEffect, useState } from "react";
import { ArrowUpRight, FileText, Plus, Unplug } from "lucide-react";
import { fileBytes, type Attachment, type FilePreview, type Snapshot } from "../../../Windows/Shared/contracts";
import { call, errorText } from "../../OxClient";
import { useLoad, wait, Group, Row, row, SearchBox, Empty, type Failure, type Notify, type Navigate } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { isAgentDownload, messageFilePath, opensInApp } from "../../../Windows/Shared/files";
import { Canvas } from "./CanvasViews";
import { FileTable } from "./FileCardView";
import { canMutateFile, fileActions, FileLibraryRow, FileRenameAlert, isOriginalFile, useFileMenu } from "./FileComponents";
import { usePresentedFileChange } from "./PresentedFileChanges";
import { ZoomableImage, ZoomablePDF } from "./FileScreen";
import { ConversationFileResolver, Markdown, type OpenFile } from "../Conversation/ConversationMarkdown";
import { Editor } from "../Profile/ProfileSettingsView";
import { t } from "../../../Windows/Renderer/L10n";

export const folderParts = (path: string, state: Snapshot) => path.split("/").filter(Boolean).map((part, index, parts) =>
  index === 1 && parts[0] === "conversations" ? state.conversations.find(item => item.id === part)?.title || t("Conversation")
    : index === 0 && part === "conversations" ? t("Conversations") : part);

export function Files({ path, profile, push, state, update, onError, notify }: { path: string; profile?: string; push: Navigate; state: Snapshot; update: (data: Snapshot) => void; onError: Failure; notify: Notify }) {
  const [items, refresh] = useLoad(() => call("files", { path, profile }), [path, profile, state.profile.id, state.mounts.length], onError);
  const [search, setSearch] = useState("");
  const [openMenu, menu] = useFileMenu({ profile, onChanged: refresh, onError, notify });
  const filtered = items?.filter(item => item.name.toLowerCase().includes(search.toLowerCase()));
  return <>
    <SearchBox label={t("Search files")} value={search} onChange={setSearch} />
    {path && <p className="picker-help">{folderParts(path, state).join(" / ")}</p>}
    {!path && !profile && <Group>{row(t("Mount Folder"), <Plus size={19} />, () => void call("mountAdd", undefined).then(data => { if (data) { update(data); refresh(); } }, onError))}
      {row(t("Open in File Explorer"), <ArrowUpRight size={18} />, () => void call("profileReveal", undefined).catch(onError))}</Group>}
    {!filtered ? wait : filtered.length ? <Group>{filtered.map(item => <FileLibraryRow key={item.path} file={/^conversations(?:\/[^/]+)?$/.test(item.path) ? { ...item, name: folderParts(item.path, state).at(-1)! } : item} profile={profile}
      testID={"files.item." + item.path} onMenu={openMenu} onClick={() => push({ type: item.kind === "file" ? "file" : "files", value: item.path })} />)}</Group> : <Empty text={search ? t("No matching files") : t("No files here yet")} />}
    {path === "mounts" && state.mounts.length > 0 && <Group title={t("Folder access")}>{state.mounts.map(mount => <Row key={mount.name} text={t("Disconnect %@", mount.name)}
      icon={<Unplug size={18} />} onClick={() => void call("mountRemove", { name: mount.name }).then(data => { update(data); if (!data.mounts.some(item => item.name === mount.name)) notify(t("Folder disconnected")); }, onError)} />)}</Group>}
    {menu}
  </>;
}

export function FileDetail({ path, profile, attachment, push, back, replace, notify, onError }: { path: string; profile?: string; attachment?: Attachment;
  push: Navigate; back: () => void; replace: Navigate; notify: Notify; onError: Failure }) {
  const [loaded, setLoaded] = useState<{ file: FilePreview } | { error: string }>();
  const [revision, setRevision] = useState(0);
  const [renaming, setRenaming] = useState(false);
  const refresh = () => setRevision(current => current + 1);
  useEffect(() => {
    let live = true;
    const reading = attachment && attachment.size > fileBytes ? Promise.resolve<FilePreview>({ mime: attachment.mime, previewUnavailable: true }) : attachment ? call("attachmentPreview", { id: attachment.id }).then((url): FilePreview => ({ url, mime: attachment.mime })) : call("fileRead", { path, profile });
    void reading.then(file => { if (live) setLoaded({ file }); }, error => { if (live) setLoaded({ error: errorText(error) }); });
    return () => { live = false; };
  }, [path, profile, attachment?.id, revision]);
  usePresentedFileChange(isOriginalFile(attachment?.id ?? path) ? attachment?.id ?? path : undefined, profile, refresh);
  if (!loaded) return wait;
  if ("error" in loaded) return <div className="file-fallback" role="alert"><p>{loaded.error}</p><Button onClick={refresh}>{t("Try Again")}</Button></div>;
  const value = loaded.file;
  const name = attachment?.name ?? value.name ?? path.split(/[\\/]/).at(-1) ?? t("File");
  const id = attachment?.id ?? path;
  const saved = !attachment || !/^[a-f0-9-]{36}$/.test(attachment.id) && !attachment.id.startsWith("artifacts/");
  const stored = !attachment || isOriginalFile(attachment.id);
  const editable = !attachment && !/^(?:mounts|skills)\//.test(path) && (!path.startsWith("repositories/") || path.startsWith("repositories/local/"));
  const openable = stored && isOriginalFile(id) && opensInApp(name);
  const actions = fileActions({ path: id, name, profile, readOnly: !stored, onError, notify, onRename: () => setRenaming(true), onDeleted: back });
  const openButton = openable && <Button data-testid="files.open" onClick={() => void call("fileOpen", { path: id, profile }).catch(onError)}>{t("Open File")}</Button>;
  const conversation = /^conversations\/(\d+)\//.exec(id)?.[1];
  const open: OpenFile = file => {
    const target = messageFilePath(file, conversation);
    void call("fileExists", { path: target, profile }).catch(() => true).then(found => {
      if (found) push({ type: "file", value: target, profile });
      else notify(t("This file was removed."));
    });
  };
  return <>
    <div className="file-display">
      {value.previewUnavailable ? <div className="file-fallback"><FileText size={34} /><p>{name}</p><p>{t("This file is too large to preview.")}</p></div>
        : value.mime === "text/markdown" && value.text !== undefined ? <ConversationFileResolver value={{ conversation, revision: 0, profile }}><Markdown text={value.text} onFile={open} onError={onError} /></ConversationFileResolver>
        : value.text !== undefined && /\.(?:csv|tsv)$/i.test(name) ? <FileTable text={value.text} name={name} />
        : value.text !== undefined ? <pre>{value.text}</pre>
        : value.mime.startsWith("image/") && value.url ? <ZoomableImage url={value.url} name={name} />
        : value.mime.startsWith("video/") ? <video src={value.url} controls />
        : value.mime.startsWith("audio/") ? <audio src={value.url} controls />
        : value.mime === "text/html" && value.url ? value.canvas === false ? <iframe src={value.url} title={name} sandbox="" /> : <Canvas url={value.url} name={name} />
        : value.mime === "application/pdf" && value.url ? <ZoomablePDF url={value.url} name={name} />
        : <div className="file-fallback"><FileText size={34} /><p>{name}</p>{openButton}</div>}
    </div>
    {saved && <Group>
      {editable && value.text !== undefined && row(t("Edit"), <FileText size={18} />, () => push({ type: "fileEdit", value: path }))}
      {actions.map(action => <Row key={action.id} text={action.text} icon={action.icon} destructive={action.destructive} testID={`files.detail.${action.id}`} onClick={action.run} />)}
    </Group>}
    {renaming && <FileRenameAlert file={{ name, path: id, kind: "file", size: value.size ?? 0 }} profile={profile} onError={onError} onDone={() => setRenaming(false)}
      onRenamed={next => replace({ type: "file", value: next, profile, attachment: attachment && { ...attachment, id: next, name: next.split("/").at(-1)! } })} />}
  </>;
}

export function FileEdit({ path, profile, back, onError, notify }: { path: string; profile?: string; back: () => void; onError: Failure; notify: Notify }) {
  const [value] = useLoad(() => call("fileRead", { path, profile }), [path, profile], onError);
  if (!value) return wait;
  if (value.text === undefined) return <Empty text={t("This file is available as a preview.")} />;
  return <Editor name={path} initial={value.text} onError={onError} save={async text => { await call("fileWrite", { path, text, profile }); notify(t("File saved")); back(); }} />;
}
