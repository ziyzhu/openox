import type { Conversations } from "../Conversations/ConversationManager";
import { OxFunctionCatalog } from "../VM/OxFunctionCatalog";
import { VirtualMachineError, type VirtualMachineOutput } from "../VM/VirtualMachine";
import { Log, errorText } from "../../Diagnostics/Logging";
import { ProfileRPCError, type Handlers } from "./ProfileRPC";

type Evaluate = (key: string, source: string, signal: AbortSignal) => Promise<VirtualMachineOutput>;

export function vmCommands(conversations: Conversations, resolve: (sessionID: unknown, signal: AbortSignal) => Promise<string>, evaluate: Evaluate): Handlers {
  let scratch: Promise<string> | undefined;
  const session = (sessionID: unknown, signal: AbortSignal) => {
    if (typeof sessionID === "string" && sessionID) return resolve(sessionID, signal);
    scratch ??= conversations.create(true, "New conversation", []).then(({ id }) => id, error => { scratch = undefined; throw error; });
    return scratch;
  };
  const execute = async (sessionID: unknown, source: string, label: string, signal: AbortSignal) => {
    const key = await session(sessionID, signal);
    Log.agent.debug(`ProfileProtocol.${label} session=${key}`);
    try {
      const { value, logs } = await evaluate(key, source, signal);
      return { value: value ?? null, logs };
    } catch (error) {
      signal.throwIfAborted();
      throw new ProfileRPCError(-32000, errorText(error), { logs: error instanceof VirtualMachineError ? error.logs : [] });
    }
  };
  return {
    "vm.inspect": async ({ sessionId }, signal) => {
      const key = await session(sessionId, signal);
      const { value } = await evaluate(key, `return await ox.fs.ls({ path: "", limit: 100, purpose: "Inspect filesystem" });`, signal);
      return { value: {
        host: { kind: "windows", mode: "desktop", transport: "websocket" },
        vm: { contract: "ox", engine: "quickjs", lifetime: "profile", sessionBinding: "conversation", functionCount: OxFunctionCatalog.names.length },
        session: { id: conversations.wireID(key), temporary: key.startsWith("temporary:") },
        vfsRoots: String(value).split("\n").filter(line => line.endsWith("/")).map(line => line.slice(0, -1)),
      } };
    },
    "vm.functions": ({ function: name }) => {
      if (typeof name !== "string") return { value: { functions: OxFunctionCatalog.buildCompact() } };
      const catalog = OxFunctionCatalog.build() as Record<string, unknown>;
      const help = (OxFunctionCatalog.buildHelpText() as Record<string, string>)[name];
      if (!Object.hasOwn(catalog, name) || help === undefined) throw new ProfileRPCError(-32000, `unknown VM function: ${name}`);
      return { value: { name, schema: catalog[name], help } };
    },
    "vm.call": ({ sessionId, function: name, arguments: input }, signal) => {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new ProfileRPCError(-32000, "VM function arguments must be an object");
      if (typeof name !== "string" || !OxFunctionCatalog.names.includes(name)) throw new ProfileRPCError(-32000, `unknown VM function: ${String(name)}`);
      return execute(sessionId, `return await ${name}(${JSON.stringify(input)});`, `call function=${name}`, signal);
    },
    "vm.eval": ({ sessionId, script }, signal) => {
      if (typeof script !== "string" || !script) throw new ProfileRPCError(-32000, "missing script");
      return execute(sessionId, script, `eval bytes=${Buffer.byteLength(script)}`, signal);
    },
  };
}
