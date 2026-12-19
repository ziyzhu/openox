import { Log } from "../../Diagnostics/Logging";
import type { OxFunctionCall, OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import type { WebFetchClient } from "../Services/Web/PublicWeb/WebFetchClient";
import { mediaType } from "./FileSystemFunctions";
import { OxFunctionError, profileRequired } from "../VM/OxFunctionError";

type FileMount = { path: string; access: "readOnly" | "readWrite" };

const actions: Record<string, string> = {
  stat: "ox.fs.stat", list: "ox.fs.list", read: "ox.fs.read", write: "ox.fs.write", edit: "ox.fs.edit", rm: "ox.fs.rm",
  mkdir: "ox.fs.mkdir", move: "ox.fs.move", copy: "ox.fs.copy", glob: "ox.fs.glob", grep: "ox.fs.grep",
};
const mutations = new Set(["write", "edit", "rm", "mkdir", "move", "copy"]);
const mountTitles: Record<string, string> = { write: "Write to ", edit: "Write to ", mkdir: "Create directory in ", move: "Move within ", copy: "Copy within " };

function capitalized(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function fileSystemMounts(temporary: boolean, services: boolean, app: boolean): FileMount[] {
  const hosted: FileMount[] = temporary ? [] : [{ path: "repositories", access: "readWrite" }, { path: "mounts", access: "readWrite" }];
  return [...hosted, { path: "skills", access: temporary ? "readOnly" : "readWrite" }, ...app ? [{ path: "app", access: temporary ? "readOnly" as const : "readWrite" as const }] : [], ...services ? [{ path: "services", access: "readOnly" as const }] : [], { path: "tmp", access: "readOnly" }, { path: "", access: "readOnly" }];
}

export function agentFileSystemFunctions(host: OxFunctionHost, web: WebFetchClient): Record<string, OxFunctionHandler> {
  const validate = async (call: OxFunctionCall, operation: string, args: Record<string, unknown>) => {
    const validated = await call.profile.command<Record<string, unknown> | null>({ action: "filesystemValidate", operation, arguments: args,
      profileID: call.reference.profileID, conversationID: call.reference.conversationID });
    if (!validated || typeof validated !== "object") throw new Error("Invalid agent filesystem request");
    return validated;
  };
  const authorizeMounted = async (call: OxFunctionCall, operation: string, paths: string[], purpose: string, args: Record<string, unknown>) => {
    const folders = new Set(paths.filter(path => path.startsWith("mounts/")).map(path => path.split("/")[1] ?? ""));
    for (const folder of folders) {
      const title = mountTitles[operation];
      if (title) await host.confirm(call, title + folder, purpose, args);
    }
  };
  const operation = (name: string): OxFunctionHandler => async (options, call) => {
    const action = actions[name]!;
    const fields = await validate(call, name, Object.fromEntries(Object.entries(options).filter(([, value]) => value !== null)));
    const path = typeof fields.from === "string" ? fields.from : typeof fields.path === "string" ? fields.path : undefined;
    if (path === undefined) throw new Error("Invalid agent filesystem request");
    const { purpose: stated, ...args } = fields;
    const purpose = typeof stated === "string" ? stated : `${capitalized(name)} ${path}`;
    const recorded: Record<string, unknown> = { ...args };
    if (typeof recorded.base64 === "string") {
      recorded.bytes = Math.floor(recorded.base64.length / 4) * 3;
      delete recorded.base64;
    }
    const paths = [path, ...typeof args.to === "string" ? [args.to] : []];
    if (mutations.has(name)) {
      for (const candidate of paths) {
        const root = candidate.split("/")[0] ?? "";
        if (root === "app" && call.files.hasAppFiles && name !== "write" && name !== "edit") {
          throw new OxFunctionError("not_supported", "App files do not support deletion, directory creation, moves, or copies.", "Use the edit tool on app/providers.json or app/services.json.");
        }
        if (call.temporary && ["MEMORY.md", "skills", "history"].includes(root)) throw profileRequired(action);
      }
    }
    if (name === "rm") {
      const confirm = () => host.confirm(call, "Move to Recycle Bin", purpose, recorded);
      let approved = false;
      await host.services.approveBuiltIn(action, async () => { await confirm(); approved = true; }, purpose, recorded);
      if (!approved) await confirm();
    } else {
      await host.approveBuiltIn(action, call, purpose, recorded);
      if (mutations.has(name)) await authorizeMounted(call, name, paths, purpose, recorded);
    }
    call.signal.throwIfAborted();
    host.services.checkBuiltIn(action);
    const result = await call.profile.fileSystem(call.files, call.reference, name, { ...args, purpose }, fileSystemMounts(call.temporary, host.services.hasFileServices(await host.attachedServices(call)), call.files.hasAppFiles), call.signal);
    Log.session.info(`bridge.fs.operation name=${name} path=${path} profile=${call.reference.profileID}`);
    return result;
  };
  const attach: OxFunctionHandler = async (options, call) => {
    const purpose = typeof options.purpose === "string" ? options.purpose : "Attach file";
    const requested = String(options.path);
    if (/^https?:/i.test(requested)) {
      await host.approveBuiltIn("ox.fs.attach", call, purpose, { path: requested });
      const file = await web.attachment(requested, call.callID, call.signal);
      const media = { ...mediaType(file.displayName, file.data), displayName: file.displayName, data: file.data };
      call.appendTransientAttachment(media);
      Log.session.info(`bridge.fs.attach bytes=${file.data.byteLength} mimeType=${media.mimeType}`);
      return { filename: file.displayName, contentType: file.mimeType, bytes: file.data.byteLength, kind: media.kind };
    }
    const normalized = await validate(call, "read", { path: requested, purpose });
    const source = normalized.path;
    if (typeof source !== "string") throw new Error("Invalid attachment path");
    await host.approveBuiltIn("ox.fs.attach", call, purpose, { path: source });
    const media = await call.files.media(source, call.signal);
    call.appendTransientAttachment(media);
    Log.session.info(`bridge.fs.attach bytes=${media.data.byteLength} mimeType=${media.mimeType}`);
    return { filename: media.displayName, contentType: media.mimeType, bytes: media.data.byteLength, kind: media.kind };
  };
  return {
    ...Object.fromEntries(Object.keys(actions).map(name => [`ox.fs.${name}`, operation(name)])),
    "ox.fs.attach": attach,
  };
}
