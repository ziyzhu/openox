import { randomUUID } from "node:crypto";
import type { Conversation } from "../../Windows/Shared/contracts";
import { Log } from "../../Diagnostics/Logging";
import { ProfileRPCError, type Handlers } from "./ProfileRPC";

const pieceBytes = 512 * 1024;
const maximumBytes = 32 * 1024 * 1024;
const refused = (message: string) => new ProfileRPCError(-32000, message);

type Snapshot = { id: string; data: Uint8Array; conversation: string; path: string; offset: number };
type State = { kind: "preparing" } | { kind: "sending"; snapshot: Snapshot };

export function fileDownloadCommands(host: {
  conversation: (id: unknown, signal: AbortSignal) => Promise<Conversation>;
  available: (conversation: string, path: string) => Promise<boolean>;
  read: (conversation: string, path: string) => Promise<Uint8Array>;
}): Handlers {
  const downloads = new WeakMap<AbortSignal, State>();
  const send = async (snapshot: Snapshot, signal: AbortSignal) => {
    if (!await host.available(snapshot.conversation, snapshot.path)) throw refused("The download conversation is no longer available");
    const { id, data, offset } = snapshot;
    const end = Math.min(offset + pieceBytes, data.byteLength);
    if (end < data.byteLength) downloads.set(signal, { kind: "sending", snapshot: { ...snapshot, offset: end } });
    else {
      downloads.delete(signal);
      Log.session.info(`FileDownload.complete conversation=${snapshot.conversation} bytes=${end}`);
    }
    return { transferId: id, offset, size: data.byteLength, data: Buffer.from(data.subarray(offset, end)).toString("base64") };
  };
  return {
    "files.download": async ({ conversationId, path, attachmentId, transferId }, signal) => {
      const state = downloads.get(signal);
      if (typeof transferId === "string" && path === undefined && attachmentId === undefined && conversationId == null) {
        if (state?.kind !== "sending" || state.snapshot.id !== transferId.toLowerCase()) throw refused("File download is unavailable; start a new download");
        downloads.delete(signal);
        return send(state.snapshot, signal);
      }
      if (transferId !== undefined || (path === undefined) === (attachmentId === undefined)) {
        throw new ProfileRPCError(-32602, "Pass exactly one file path, attachment ID, or transfer ID");
      }
      if (state) throw refused("A file download is already in progress on this connection");
      downloads.set(signal, { kind: "preparing" });
      try {
        const conversation = await host.conversation(conversationId, signal);
        const source = typeof path === "string" ? path.replace(/^\/+/, "")
          : conversation.messages.flatMap(message => message.attachments ?? []).find(({ id }) => id === attachmentId)?.id;
        if (!source) throw refused("Attachment not found in this conversation");
        const data = await host.read(conversation.id, source);
        if (data.byteLength > maximumBytes) throw refused("File exceeds the 32 MiB download limit");
        Log.session.info(`FileDownload.start conversation=${conversation.id} bytes=${data.byteLength}`);
        return await send({ id: randomUUID(), data, conversation: conversation.id, path: source, offset: 0 }, signal);
      } finally { if (downloads.get(signal)?.kind === "preparing") downloads.delete(signal); }
    },
  };
}
