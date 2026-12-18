import type { Vault } from "../../Windows/Main/providers";
import type { SecretType } from "../../Windows/Shared/contracts";
import { Log } from "../../Diagnostics/Logging";
import { ActionDenied } from "../Services/ActionPolicy";
import type { OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import { Secret } from "./Secret";

function secretValues(type: SecretType, value: unknown): Record<string, string> {
  const names = Secret.fields(type);
  if (typeof value === "string" && names.length === 1) return Secret.values(type, { [names[0]!]: value });
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Secret value must be a string or an object of ${type} fields`);
  if (Object.values(value).some(item => typeof item !== "string")) throw new Error("Secret value fields must be strings");
  return Secret.values(type, value as Record<string, string>);
}

export function secretFunctions(host: OxFunctionHost, vault: Vault): Record<string, OxFunctionHandler> {
  return {
    "ox.secret.list": async (options, call) => {
      await host.approveBuiltIn("ox.secret.list", call, String(options.purpose));
      return (await vault.secrets()).map(item => ({ key: item.id, displayName: item.name, fields: [...item.fields].sort(), available: item.available,
        type: item.type ?? null, serviceID: item.serviceID ?? null }));
    },
    "ox.secret.add": async (options, call) => {
      const key = String(options.key), type = options.type as SecretType;
      Secret.checkKey(key);
      const serviceID = typeof options.serviceID === "string" ? options.serviceID : undefined;
      if (serviceID !== undefined && (!serviceID || serviceID.length > 300)) throw new Error("Invalid secret serviceID");
      const values = secretValues(type, options.value);
      call.redact(Object.values(values));
      await host.approveBuiltIn("ox.secret.add", call, String(options.purpose), { key, type, serviceID, value: "[redacted]" });
      call.signal.throwIfAborted();
      await vault.saveSecret(key, { name: Secret.displayName(type, serviceID, key, values), fields: values, serviceID });
      Log.app.info(`Secret.add key=${key} type=${type} serviceID=${serviceID ?? "none"}`);
      return { key, status: "saved" };
    },
    "ox.secret.delete": async (options, call) => {
      const key = String(options.key);
      if (!(await vault.secrets()).some(item => item.id === key)) throw new Error("Secret entry was not found");
      host.services.checkBuiltIn("ox.secret.delete");
      try { await host.confirm(call, `Delete secret ${key}?`, "Connections using it will need to be set up again."); }
      catch (error) {
        if (error instanceof ActionDenied) return { key, status: "cancelled" };
        throw error;
      }
      call.signal.throwIfAborted();
      await vault.removeSecret(key);
      return { key, status: "deleted" };
    },
  };
}
