import { FileError } from "@earendil-works/pi-durable/env";
import { oxError } from "../../../../packages/agent/src/adapters/ios/ox-error";
import { ActionDenied } from "../Services/ActionPolicy";
import { errorText } from "../../Diagnostics/Logging";

export type OxFunctionErrorValue = { code: string; message: string; recovery: string };

export class OxFunctionError extends Error {
  constructor(readonly code: string, message: string, readonly recovery: string) {
    super(message);
  }

  get value(): OxFunctionErrorValue {
    return { code: this.code, message: this.message, recovery: this.recovery };
  }

  static fromValue(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { code, message, recovery } = value as Record<string, unknown>;
    if (typeof code !== "string" || typeof message !== "string" || typeof recovery !== "string") return undefined;
    return new OxFunctionError(code, message, recovery);
  }

  static from(error: unknown): OxFunctionError {
    if (error instanceof OxFunctionError) return error;
    if (error instanceof Error && (error.name === "AbortError" || error.message.startsWith("Request cancelled"))) {
      return new OxFunctionError("cancelled", "The operation was cancelled.", "Stop. Do not repeat the operation unless the user asks; inspect any possible effects before retrying a write.");
    }
    if (error instanceof ActionDenied) {
      return new OxFunctionError("permission_denied", error.message, "Stop. Do not repeat an action the user denied.");
    }
    const structured = OxFunctionError.fromValue(error);
    if (structured) return structured;
    if (error instanceof FileError) {
      const failure = oxError(error);
      return new OxFunctionError(failure.code, failure.message, failure.recovery);
    }
    if (error instanceof TypeError && /fetch failed|network|ECONN|ENOTFOUND|socket/i.test(error.message)) {
      return new OxFunctionError("transport_error", "The service connection failed; the action may have taken effect.", "Inspect the connection and resulting service state before deciding whether to retry. Do not automatically replay a write after a transport failure.");
    }
    return new OxFunctionError("operation_failed", errorText(error),
      "Inspect the relevant resource and help before deciding how to proceed. Effects may have occurred; verify state before retrying a write. Do not repeat a cancelled or denied user interaction.");
  }
}

export function profileRequired(name: string) {
  return new OxFunctionError("profile_required", `${name}: Temporary conversations can't save changes.`,
    "Ask the user to continue in a Profile stored on this device to keep this result.");
}
