import type { Vault } from "../../../Windows/Main/providers";
import type { FollowIntent, UserForm } from "../../../Windows/Shared/contracts";
import { gitCredentialDestination } from "../../Services/Repository/Repository+Remote";
import type { OxFunctionHandler, OxFunctionHost } from "../../VM/OxFunctionBridge";
import { OxFunctionError } from "../../VM/OxFunctionError";
import { resolveUserInput, userInputRequest, type UserInput } from "../UserInputRequest";

function followIntents(value: unknown): FollowIntent[] {
  const invalid = (message: string) => new OxFunctionError("invalid_arguments", `ox.user.follow: ${message}`, "Correct the intents and call it again.");
  if (!Array.isArray(value) || value.length > 2) throw invalid("provide at most 2 intents");
  const intents = value.map((entry: { kind?: unknown; label?: unknown; message?: unknown } | null) => {
    if (entry?.kind !== "send") throw invalid("unsupported intent kind");
    const label = String(entry.label ?? "").trim(), message = String(entry.message ?? "").trim();
    if (!label || label.length > 80 || !message || message.length > 1000) throw invalid("send needs a short label and message");
    return { label, message };
  });
  if (new Set(intents.map(intent => intent.label.toLowerCase())).size !== intents.length) throw invalid("intents must be unique");
  return intents;
}

export function userFunctions(host: OxFunctionHost, vault: Vault): Record<string, OxFunctionHandler> {
  const services = host.services;
  return {
    "ox.user.follow": async (options, call) => {
      const intents = followIntents(options.intents);
      await host.approveBuiltIn("ox.user.follow", call, String(options.purpose), { count: intents.length });
      call.signal.throwIfAborted();
      await host.followUser(call, intents);
      return null;
    },
    "ox.user.progress": async (options, call) => {
      const message = String(options.message ?? "").trim();
      if (!message || message.length > 2000) throw new OxFunctionError("invalid_arguments", "ox.user.progress: message must contain 1-2000 characters", "Shorten the message and call it again.");
      await host.approveBuiltIn("ox.user.progress", call, String(options.purpose), { message });
      call.signal.throwIfAborted();
      await host.reportProgress(call, message);
      return null;
    },
    "ox.user.choose": async (options, call) =>
      host.choose(call, String(options.purpose), String(options.body), options.options as string[]),
    "ox.user.input": async (options, call) => {
      const input = options as UserInput & { purpose: string };
      const scope = await host.secretScope(call);
      const request = await userInputRequest(input, id => vault.secretOwner(id), id => {
        if (!id.startsWith("git:")) return services.resolveService(id).view.id;
        gitCredentialDestination(id);
        return id;
      });
      const recipients = new Map<string, NonNullable<UserForm["services"]>[number]>();
      const destinations = new Map<string, string>();
      for (const { storage, label } of request.fields) {
        if (storage.kind === "plain") continue;
        const git = storage.serviceID.startsWith("git:");
        if (git && storage.kind !== "oneTime") throw new Error("Use a one-time protected form for a Git token.");
        const service = git ? { id: storage.serviceID, name: storage.serviceID.slice(4) } : services.get(storage.serviceID).view;
        const destination = git ? gitCredentialDestination(service.id) : services.apiDestination(service.id);
        destinations.set(service.id, destination);
        const key = `${service.id}:${storage.kind}`;
        recipients.set(key, { name: service.name, destination, saved: storage.kind === "secret", fields: [...(recipients.get(key)?.fields ?? []), label] });
      }
      const form: UserForm = { fields: request.fields.map(({ storage, prefill, ...field }) => ({ ...field, ...(storage.kind === "plain" && prefill !== undefined ? { prefill } : {}) })),
        link: request.link, services: [...recipients.values()], plain: request.fields.every(({ storage }) => storage.kind === "plain") };
      scope.check();
      await host.approveBuiltIn("ox.user.input", call, input.purpose, { fieldNames: request.fields.map(field => field.label), recipients: form.services });
      scope.check();
      const destinationFor = (id: string) => {
        const destination = destinations.get(id);
        const current = id.startsWith("git:") ? gitCredentialDestination(id) : services.apiDestination(id);
        if (!destination || current !== destination) throw new Error("The service destination changed. Review it before submitting this value.");
        return destination;
      };
      return host.form(call, input.purpose, request.body, form, (values, active) => {
        const check = () => { active(); scope.check(); services.checkBuiltIn("ox.user.input"); for (const id of destinations.keys()) destinationFor(id); };
        return resolveUserInput(request, values, scope.id, services.secretInputs, groups => vault.saveServiceSecrets(groups, check), check, destinationFor);
      });
    },
  };
}
