import contracts from "../../../../../packages/agent/src/functions/repository/contracts.json" with { type: "json" };
import type { OxFunctionCall, OxFunctionHandler, OxFunctionHost } from "../../VM/OxFunctionBridge";
import { repositoryURL } from "./Repository+Remote";

type ConnectInput = { purpose: string; origin: string; commit?: string; token?: { $secret: string } };
type RepositoryInput = { purpose: string; repository: string; service?: string; enabled?: boolean; compare?: boolean };
type ExportInput = { purpose: string; name: string; services?: string[]; skills?: string[] };
const operations = ["list", "sync", "disconnect", "enable", "conflicts", "resolve"] as const;
export const repositoryFunctionNames = Object.keys(contracts);

export function repositoryFunctions(host: OxFunctionHost, mountedPath: (path: string) => Promise<string>,
  saveExport: (call: OxFunctionCall, filename: string, data: Buffer) => Promise<string>): Record<string, OxFunctionHandler> {
  const services = host.services;
  const connect: OxFunctionHandler = async (options, call) => {
    const input = options as ConnectInput;
    const action = "ox.repository.connect";
    const signal = call.signal;
    if (/^\/?mounts\//.test(input.origin)) {
      if (input.token || input.commit) throw new Error("Git tokens and commit pins apply only to HTTPS Git repositories.");
      const folder = await mountedPath(input.origin);
      await host.approveBuiltIn(action, call, input.purpose, { origin: input.origin });
      services.checkBuiltIn(action);
      if (await mountedPath(input.origin) !== folder) throw new Error("The granted folder changed. Select it again.");
      const { added: _, ...connected } = await services.connectMountedRepository(folder, signal, input.origin, () => services.checkBuiltIn(action));
      return { ...connected, origin: input.origin, connected: true };
    }
    const origin = repositoryURL(input.origin);
    const scope = input.token ? await host.secretScope(call) : undefined;
    await host.approveBuiltIn(action, call, input.purpose, { origin: origin.href, commit: input.commit ?? null, token: !!input.token });
    const check = () => { signal.throwIfAborted(); scope?.check(); services.checkBuiltIn(action); };
    check();
    const token = scope && input.token ? services.repositoryToken(origin, input.token, scope) : undefined;
    return services.connectRepository(origin, input.commit, token, signal, check);
  };
  const exportSource: OxFunctionHandler = async (options, call) => {
    const input = options as ExportInput;
    const action = "ox.repository.export";
    await host.approveBuiltIn(action, call, input.purpose, input);
    const check = () => { call.signal.throwIfAborted(); services.checkBuiltIn(action); };
    const { data, filename, ...metadata } = await services.exportRepository(input.name, input.services ?? [], input.skills ?? [], check);
    check();
    const path = await saveExport(call, filename, data);
    return { ...metadata, path, bytes: data.length, exported: true };
  };
  const operation = (kind: typeof operations[number]): OxFunctionHandler => async (options, call) => {
    const input = options as RepositoryInput;
    const name = `ox.repository.${kind}`;
    const signal = call.signal;
    const check = () => { signal.throwIfAborted(); services.checkBuiltIn(name); };
    await host.approveBuiltIn(name, call, input.purpose, { repository: input.repository, service: input.service, enabled: input.enabled, compare: input.compare });
    check();
    switch (kind) {
      case "list": return services.repositoryList();
      case "sync": return services.syncRepository(input.repository, signal, check);
      case "disconnect": return services.removeRepository(input.repository, check);
      case "enable": return services.setRepositoryEnabled(input.repository, input.enabled!, input.service, check);
      case "conflicts": return services.repositoryConflicts(input.service, input.compare);
      case "resolve": return services.resolveRepositoryConflict(input.service!, input.repository, await host.attachedServices(call), check);
    }
  };
  return {
    "ox.repository.connect": connect,
    "ox.repository.export": exportSource,
    ...Object.fromEntries(operations.map(kind => [`ox.repository.${kind}`, operation(kind)])),
  };
}
