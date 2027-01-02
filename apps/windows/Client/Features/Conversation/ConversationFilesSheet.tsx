import { call } from "../../OxClient";
import { Empty, Group, useLoad, wait, type Failure, type Navigate, type Notify } from "../../UI/SettingsComponents";
import { FileLibraryRow, useFileMenu } from "../Files/FileComponents";
import { t } from "../../../Windows/Renderer/L10n";

export function ConversationFilesSheet({ id, temporary, running, push, onError, notify }: { id: string; temporary?: boolean; running?: boolean; push: Navigate; onError: Failure; notify: Notify }) {
  const [files, refresh] = useLoad(() => call("conversationFiles", { id }), [id], onError);
  const [openMenu, menu] = useFileMenu({ readOnly: temporary || running, onChanged: refresh, onError, notify });
  if (!files) return wait;
  return <div data-testid="conversation.file.list">
    {files.length ? <Group>{files.map(file => <FileLibraryRow key={file.path} file={file} testID={"conversation.file.item." + file.path} onMenu={temporary ? undefined : openMenu}
      onClick={() => push({ type: "file", value: file.path, attachment: temporary ? { id: file.path, name: file.name, mime: file.mime ?? "application/octet-stream", size: file.size } : undefined })} />)}</Group> : <Empty text={t("No files here yet")} />}
    {menu}
  </div>;
}
