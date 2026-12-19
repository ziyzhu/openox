import { Log, errorText } from "../../Diagnostics/Logging";
import { ProfileRPCError, type Handlers } from "./ProfileRPC";

type ProfileHost = {
  check: (signal: AbortSignal) => void;
  row: () => { id: string; name: string; location: string; version: string; active: boolean };
  memory: () => Promise<string>;
  busy: () => Promise<boolean>;
  rename: (name: string) => Promise<unknown>;
  writeMemory: (memory: string) => Promise<unknown>;
};

const refused = (message: string) => new ProfileRPCError(-32000, message);

export class ProfileCommands {
  private operation?: string;

  constructor(private readonly check: (signal: AbortSignal) => void) {}

  handler(name: string, body: (params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>, mutation = false) {
    return async (params: Record<string, unknown>, signal: AbortSignal) => {
      this.check(signal);
      if (this.operation) throw refused("A Profile operation is in progress; retry after it completes");
      if (mutation) this.operation = name;
      try {
        const result = await body(params, signal);
        Log.app.info(`ProfileAdministration completed operation=${name}`);
        return result;
      } catch (error) {
        Log.app.error(`ProfileAdministration failed operation=${name} error=${errorText(error)}`);
        throw error;
      } finally { if (mutation) this.operation = undefined; }
    };
  }
}

export function profileCommands(commands: ProfileCommands, host: ProfileHost): Handlers {
  const result = async () => ({ profile: host.row(), memory: await host.memory(), soul: "" });
  return {
    "profile.inspect": commands.handler("inspect", result),
    "profile.update": commands.handler("update", async ({ name, memory, soul }, signal) => {
      if (await host.busy()) throw refused("Stop running conversations before updating the Profile");
      if (soul != null) throw refused("Voice preferences now live in MEMORY.md. Update memory instead.");
      if (name == null && memory == null) throw refused("No Profile updates supplied");
      if (typeof memory === "string" && Buffer.byteLength(memory) > 512 * 1024) throw refused("Profile document is too large");
      host.check(signal);
      if (typeof name === "string") await host.rename(name);
      if (typeof memory === "string") await host.writeMemory(memory);
      return result();
    }, true),
  };
}
