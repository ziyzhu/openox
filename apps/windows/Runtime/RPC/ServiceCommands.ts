import type { Conversation, WebSession } from "../../Windows/Shared/contracts";
import type { Services } from "../Services/ServiceManager";
import type { ServiceOrigin } from "../Services/Service";
import { Log } from "../../Diagnostics/Logging";
import { ProfileRPCError, reporting, type Handlers } from "./ProfileRPC";
import { exposedActions } from "../Services/Web/ModelServiceContract";

const refused = (message: string) => new ProfileRPCError(-32000, message);

export function serviceCommands(services: Services, host: {
  check: (signal: AbortSignal) => void;
  current: () => Promise<Conversation | undefined>;
  attach: (conversation: string, service: string) => Promise<unknown>;
}): Handlers {
  const { check } = host;
  const resolve = (domain: unknown, signal: AbortSignal): ServiceOrigin => {
    check(signal);
    try { return services.resolveService(String(domain)); }
    catch { throw refused(`unknown service: ${String(domain)}`); }
  };
  return reporting({
    "services.list": async (_params, signal) => {
      check(signal);
      const rows = services.list().map(service => {
        const login = service.kind !== "web" ? "notRequired" : service.connected ? "signedIn" : "unknown";
        return { domain: service.id, title: service.name, phase: "idle", navigation: "idle", activeInvocations: 0, queuedInvocations: 0,
          pendingEvaluations: 0, pageCount: 0, login, signIn: login, actions: exposedActions(service.kind, service.actions) };
      });
      Log.agent.debug(`ProfileRPC.services.list count=${rows.length}`);
      return { services: rows };
    },
    "services.invoke": async ({ domain, action, args, approve, session, pageUrl }, signal) => {
      const origin = resolve(domain, signal);
      const { id, kind } = origin.view;
      Log.agent.debug(`ProfileRPC.services.invoke ${id}:${String(action)}`);
      const conversation = await host.current();
      if (!conversation) throw refused("session unavailable");
      if ((session != null || pageUrl != null) && kind !== "web") throw refused("Session routing is supported only for web services");
      if (kind === "web" && action === "login" && origin.view.actions.some(item => item.id === "listSessions")) {
        throw refused("Login requires a user interaction. Invoke the service login action through a conversation VM so Ox can present and await its live page.");
      }
      if (!conversation.services.includes(id)) {
        const name = "ox.service.attach:" + id.replace(/^device:/, "ios:").replace(/^(?:web|api|mcp):/, "");
        const { policy } = services.builtInPolicy(name).resolved;
        if (!(policy === "allow" && approve !== false || policy === "ask" && approve === true)) throw refused("Action denied: ox.service.attach");
        await host.attach(conversation.id, id);
        Log.session.info(`ProfileRPC.services.invoke attached conversation=${conversation.id} domain=${id}`);
      }
      if (approve === false) throw refused(`Action denied: ${String(action)}`);
      check(signal);
      const value = await services.call(id, String(action), args ?? {}, () => {
        if (approve !== true) throw refused(`Action denied: ${String(action)}`);
        return Promise.resolve();
      }, signal, session != null || pageUrl != null ? { session: session as WebSession | undefined ?? undefined, pageUrl: pageUrl as string | undefined ?? undefined } : undefined,
      undefined, conversation.id);
      return { value: value ?? null };
    },
    "services.evaluate": async ({ domain, script }, signal) => {
      const origin = resolve(domain, signal);
      if (typeof script !== "string" || !script) throw refused("missing id/domain/script");
      return { value: await services.debug.evaluate(origin, script) };
    },
    "services.reload": async ({ domain }, signal) => {
      const origin = resolve(domain, signal);
      Log.agent.debug(`ProfileRPC.services.reload domain=${origin.view.id}`);
      return { value: await services.debug.reload(origin) };
    },
    "services.refreshAuth": async ({ domain }, signal) => {
      const origin = resolve(domain, signal);
      Log.agent.debug(`ProfileRPC.services.refreshAuth domain=${origin.view.id}`);
      return { value: (await services.serviceSummary(origin, new Set())).login };
    },
    "services.sync": async (_params, signal) => {
      check(signal);
      const revisions = () => new Map(services.list().map(service => [service.id, JSON.stringify(service)]));
      const before = revisions();
      const { repositories } = await services.repositoryList();
      for (const { id, provenance, enabled } of repositories) if (enabled && provenance === "remote") await services.syncRepository(id, signal);
      await services.reload();
      const after = revisions();
      const changed = [...new Set([...before.keys(), ...after.keys()])].filter(id => before.get(id) !== after.get(id));
      Log.agent.debug(`ProfileRPC.services.sync changed=${changed.length}`);
      return { head: null, changed, services: after.size };
    },
  });
}
