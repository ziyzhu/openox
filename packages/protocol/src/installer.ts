export type InstallerTarget = {
  kind?: string;
  actions: { id: string }[];
};

export function registerInstaller(source: string, service: InstallerTarget, request?: (input: unknown) => unknown):
  { handlers: Map<string, (input: unknown) => unknown> } | { errors: string[] } {
  const handlers = new Map<string, (input: unknown) => unknown>();
  let ready = false;
  const requestAPI = (input: unknown) => {
    if (!ready || !request) throw new Error("not callable during registration inspection");
    return request(input);
  };
  let installations = 0;
  const action = (name: unknown, definition: { invoke?: unknown } | undefined) => {
    if (typeof name !== "string" || !name) throw new Error("action name must be a non-empty string");
    if (handlers.has(name)) throw new Error(`duplicate action: ${name}`);
    if (typeof definition?.invoke !== "function") throw new Error(`action ${name} has no invoke function`);
    handlers.set(name, definition.invoke as (input: unknown) => unknown);
  };
  const api = new Proxy(Object.freeze(service.kind === "api" ? { action, request: requestAPI } : { action }), {
    get(target, name) {
      if (name in target) return Reflect.get(target, name);
      throw new Error(`service installer does not provide ${String(name)}`);
    },
  });
  const window = {
    ox: {
      install(installer: unknown, ...extra: unknown[]) {
        installations++;
        if (installations > 1) throw new Error("service installer may run only once");
        if (typeof installer !== "function" || extra.length) throw new Error("window.ox.install takes only the installer");
        const result = installer(api);
        if (result && typeof result.then === "function") throw new Error("service installer must be synchronous");
      },
    },
  };
  const ignore = () => {};
  const silent = { log: ignore, info: ignore, warn: ignore, error: ignore, debug: ignore };
  try {
    new Function("window", "console", source)(window, silent);
  } catch (error) {
    return { errors: [`actions failed to register: ${(error as Error).message}`] };
  }
  if (installations !== 1) return { errors: ["actions must install exactly once"] };
  const declared = new Set(service.actions.map(action => action.id));
  const missing = [...declared].filter(id => !handlers.has(id)).sort();
  const extra = [...handlers.keys()].filter(id => !declared.has(id)).sort();
  if (!missing.length && !extra.length) { ready = true; return { handlers }; }
  const parts = [
    missing.length ? `missing implementations: ${missing.join(", ")}` : "",
    extra.length ? `undeclared implementations: ${extra.join(", ")}` : "",
  ].filter(Boolean);
  return { errors: [`action registration mismatch; ${parts.join("; ")}`] };
}

export function inspectInstaller(source: string, service: InstallerTarget): string[] {
  const installed = registerInstaller(source, service);
  return "errors" in installed ? installed.errors : [];
}
