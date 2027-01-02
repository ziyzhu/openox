import type { MCPTransport } from "../../Windows/Shared/contracts";
import type { OxFunctionCall, OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import { profileRequired } from "../VM/OxFunctionError";
import { ServiceUnavailable, type Services } from "./ServiceManager";
import { preferenceDomain } from "./ServicePreferences";

type MCPInput = { purpose: string; name?: string; endpoint?: string; transport?: MCPTransport; faviconUrl?: string | null };
type Origin = ReturnType<Services["get"]>;

export function serviceFunctions(host: OxFunctionHost): Record<string, OxFunctionHandler> {
  const services = host.services;
  const listing = (operation: "list" | "listAttached"): OxFunctionHandler => async (options, call) => {
    const action = `ox.service.${operation}`;
    const kind = options.kind as string | undefined;
    await host.approveBuiltIn(action, call, String(options.purpose), options);
    const attached = await host.attachedServices(call);
    const candidates = services.list().filter(service => (operation === "list" || attached.has(service.id)) &&
      (!kind || (service.kind === "device" ? "ios" : service.kind) === kind));
    const snapshots = await Promise.all(candidates.map(async service => {
      try { return await services.serviceSummary(await services.availableService(service.id), attached, operation === "list"); }
      catch (error) { if (!(error instanceof ServiceUnavailable)) throw error; }
    }));
    const invalid = operation === "list" ? await services.invalidServiceSummaries(attached, kind) : [];
    call.signal.throwIfAborted();
    services.checkBuiltIn(action);
    return [...snapshots.filter(value => value !== undefined), ...invalid].sort((a, b) => a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0);
  };
  const detach = async (call: OxFunctionCall, domain: string, purpose: string) => {
    const action = "ox.service.detach";
    await host.approveBuiltIn(action, call, purpose, { domain });
    const attached = await host.attachedServices(call);
    const target = domain.trim().toLowerCase();
    const matching = [...attached].filter(candidate => candidate.replace(/^device:/, "ios:").replace(/^(?:web|api):/, "") === target);
    if (!attached.has(target) && matching.length > 1) throw new Error("Use the full service ID to choose which service to detach.");
    const id = attached.has(target) ? target : matching[0];
    call.signal.throwIfAborted();
    services.checkBuiltIn(action);
    if (id) await host.detachService(call, id, () => services.checkBuiltIn(action));
  };
  const mcpResult = async (call: OxFunctionCall, id: string) => {
    const origin = await services.availableService(id);
    const summary = await services.serviceSummary(origin, await host.attachedServices(call));
    return { ...summary, domain: preferenceDomain(origin.view) };
  };
  const saveMCP = async (call: OxFunctionCall, input: MCPInput, previous?: Origin) => {
    const action = previous ? "ox.service.update" : "ox.service.create";
    if (call.temporary) throw profileRequired(action);
    const endpoint = services.mcpEndpoint(input.endpoint ?? previous?.view.url ?? "").href;
    await host.approveBuiltIn(action, call, input.purpose, { name: input.name, previousEndpoint: previous?.view.url, endpoint,
      transport: input.transport ?? previous?.view.transport, faviconUrl: input.faviconUrl });
    const service = await services.addMCP({ endpoint, name: input.name, transport: input.transport, faviconUrl: input.faviconUrl, replace: previous?.view.id }, {
      expected: previous,
      check: () => { call.signal.throwIfAborted(); services.checkBuiltIn(action); },
    });
    return mcpResult(call, service.id);
  };
  return {
    "ox.service.list": listing("list"),
    "ox.service.listAttached": listing("listAttached"),
    "ox.service.attach": async (options, call) => {
      const service = services.resolveService(String(options.domain));
      await host.attachService(call, service.view.id, String(options.purpose));
      return services.serviceSummary(service, await host.attachedServices(call));
    },
    "ox.service.detach": async (options, call) => {
      const domain = String(options.domain);
      await detach(call, domain, String(options.purpose));
      return { domain, detached: true };
    },
    "ox.service.delete": async (options, call) => {
      const action = "ox.service.delete";
      if (call.temporary) throw profileRequired(action);
      const domain = String(options.domain), purpose = String(options.purpose);
      const origin = services.resolveService(domain);
      const id = origin.view.id;
      if (!origin.userWritten && origin.view.kind !== "mcp") throw new Error("Choose a Local service.");
      await services.availableService(id, origin);
      const args = { domain, service: origin.view.name, ...(origin.view.kind === "mcp" ? { endpoint: origin.view.url } : {}) };
      const confirm = () => host.confirm(call, origin.view.kind === "mcp" ? "Disconnect MCP service" : "Remove Local service", purpose, args);
      let approved = false;
      await services.approveBuiltIn(action, async () => { await confirm(); approved = true; }, purpose, args);
      if (!approved) await confirm();
      const result = await services.remove(id, { expected: origin, disconnectRemoteMCP: true, check: () => {
        call.signal.throwIfAborted();
        services.checkBuiltIn(action);
      } });
      if (origin.view.kind === "mcp" || !services.list().some(service => service.id === id)) await host.detachService(call, id);
      return result;
    },
    "ox.service.inspect": async (options, call) => {
      const domain = String(options.domain), cursor = options.cursor as string | undefined;
      await host.approveBuiltIn("ox.service.inspect", call, String(options.purpose), { domain, cursor });
      return services.inspect(domain, cursor, await host.attachedServices(call));
    },
    "ox.service.validate": async (options, call) => {
      const action = "ox.service.validate";
      await host.approveBuiltIn(action, call, String(options.purpose), { domain: options.domain });
      const check = () => { call.signal.throwIfAborted(); services.checkBuiltIn(action); };
      check();
      return services.validateLocal(String(options.domain), check);
    },
    "ox.service.create": (options, call) => saveMCP(call, options as MCPInput),
    "ox.service.update": async (options, call) => {
      const input = options as MCPInput & { domain: string };
      const origin = services.resolveServiceUpdate(input.domain);
      if (input.name !== undefined && input.endpoint === undefined && input.transport === undefined && input.faviconUrl === undefined) {
        const action = "ox.service.update";
        if (call.temporary) throw profileRequired(action);
        await host.approveBuiltIn(action, call, input.purpose, { domain: input.domain, name: input.name });
        const summary = await services.serviceSummary(origin, await host.attachedServices(call));
        const renamed = await services.renameService(origin, input.name, () => {
          call.signal.throwIfAborted();
          services.checkBuiltIn(action);
        });
        return { ...summary, ...renamed };
      }
      if (origin.view.kind !== "mcp" || !origin.userWritten) throw new Error("Choose an existing Local MCP service to change its connection.");
      return saveMCP(call, input, origin);
    },
  };
}
