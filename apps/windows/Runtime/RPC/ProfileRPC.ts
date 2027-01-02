import { RPC_VERSION, isMethod, validateParams, validateResult, type MethodName, type ProfileDescription } from "@openox/protocol";
import { REPOSITORY_VERSIONS } from "@openox/protocol/repository";
import { LogContext, errorText, errorType } from "../../Diagnostics/Logging";

type Fields = Record<string, unknown>;
type ID = string | number | null;
type Handler = (params: Fields, signal: AbortSignal) => unknown | Promise<unknown>;
export type Handlers = Partial<Record<Exclude<MethodName, "profile.describe">, Handler>>;
type Identity = Pick<ProfileDescription, "implementation" | "device" | "profile">;
type Reply = { jsonrpc: "2.0"; id: ID } & ({ result: unknown } | { error: { code: number; message: string; data?: unknown } });

export class ProfileRPCError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

export function reporting(handlers: Handlers): Handlers {
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, async (params: Fields, signal: AbortSignal) => {
    try { return await handler(params, signal); }
    catch (error) { throw error instanceof ProfileRPCError ? error : new ProfileRPCError(-32000, errorText(error)); }
  }]));
}

function failure(id: ID, code: number, message: string, data?: unknown): Reply {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function object(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class ProfileRPC {
  constructor(private identity: () => Identity, private readonly handlers: Handlers,
    private readonly log: (event: string, details?: object) => void) {}

  description(): ProfileDescription {
    return { ...this.identity(), protocols: { rpc: [RPC_VERSION], repository: [...REPOSITORY_VERSIONS] },
      methods: ["profile.describe", ...Object.keys(this.handlers).filter(isMethod)] };
  }

  async handle(data: Uint8Array | string, signal: AbortSignal, admit: () => string | undefined): Promise<Reply | Reply[] | undefined> {
    let parsed: unknown;
    try { parsed = JSON.parse(typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data)); }
    catch { return failure(null, -32700, "Parse error"); }
    if (!Array.isArray(parsed)) return this.request(parsed, signal, admit);
    if (parsed.length < 1 || parsed.length > 64) return failure(null, -32600, "Invalid Request");
    const replies: Reply[] = [];
    for (const entry of parsed) {
      const reply = await this.request(entry, signal, admit);
      if (reply) replies.push(reply);
    }
    return replies.length ? replies : undefined;
  }

  private async request(input: unknown, signal: AbortSignal, admit: () => string | undefined): Promise<Reply | undefined> {
    if (!object(input) || input.jsonrpc !== "2.0" || typeof input.method !== "string") return failure(null, -32600, "Invalid Request");
    const id = input.id;
    if (id !== undefined && id !== null && typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) {
      return failure(null, -32600, "Invalid Request");
    }
    const respond = (result: Reply) => id === undefined ? undefined : result;
    const name = input.method;
    const unavailable = () => admit() ?? (signal.aborted ? "Profile unavailable; reconnect before continuing." : undefined);
    const rejectAdmission = unavailable();
    if (rejectAdmission) return respond(failure(id ?? null, -32001, rejectAdmission));
    let handler: Handler | undefined;
    if (name === "profile.describe") handler = () => this.description();
    else if (isMethod(name) && name !== "profile.describe" && Object.hasOwn(this.handlers, name)) handler = this.handlers[name];
    if (!handler) return respond(failure(id ?? null, -32601, "Method not found"));
    const params = input.params === undefined || Array.isArray(input.params) && !input.params.length ? {} : input.params;
    if (!object(params) || !validateParams(name, params)) return respond(failure(id ?? null, -32602, "Invalid params"));
    try {
      const run = handler;
      const result = await LogContext.run(id == null ? {} : { requestID: String(id).slice(0, 64) }, () => run(params, signal));
      const noLongerAdmitted = unavailable();
      if (noLongerAdmitted) return respond(failure(id ?? null, -32001, noLongerAdmitted));
      if (!validateResult(name, result)) {
        this.log("profileRPC.invalidResult", { method: name });
        return respond(failure(id ?? null, -32603, "Invalid result"));
      }
      return respond({ jsonrpc: "2.0", id: id ?? null, result });
    } catch (error) {
      if (error instanceof ProfileRPCError) return respond(failure(id ?? null, error.code, error.message, error.data));
      this.log("profileRPC.failed", { method: name, errorType: errorType(error) });
      return respond(failure(id ?? null, -32603, "Internal error"));
    }
  }
}
