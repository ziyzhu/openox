import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { C, fail, printResult, terminalText, type CliContext, type SubCommand } from "./lib.ts";
import { createProfileServiceRuntime } from "./service-runtime.ts";
import { headlessBackend, serveServiceMCP } from "./service-mcp.ts";
import { HeadlessHost, invokeHeadless } from "./service-headless.ts";
import { serveHTTP } from "./service-serve.ts";
import { requireRepository } from "./repositories.ts";

export const SERVICE_COMMANDS: Record<string, SubCommand> = {
  list: { desc: "Show the Profile's services and their live page state", fn: serviceStatus },
  mcp: { desc: "Expose available service actions as MCP tools over stdio", fn: mcp },
  invoke: { desc: "Invoke a service action in the Profile, or headless from --repository", fn: invoke },
  serve: { desc: "Serve a repository's web service actions headless over HTTP or stdio MCP (--repository, --http, --mcp)", fn: serve },
  eval: { desc: "Run a JS script on an Ox-managed service page", fn: evaluate },
  reload: { desc: "Reload a service page after active actions finish", fn: reload },
  "refresh-auth": { desc: "Recheck a service's authentication state", fn: refreshAuth },
  sync: { desc: "Refresh service definitions and invalidate changed live services", fn: syncServices },
};

function userAgentOption(values: Record<string, string | boolean | undefined>): string | undefined {
  if (values["user-agent"] === undefined) return undefined;
  const value = String(values["user-agent"]).trim();
  if (!value || /[\r\n]/.test(value)) fail("--user-agent requires a non-empty single-line value");
  return value;
}

async function serve(args: string[], context: CliContext): Promise<void> {
  const parsed = options(args, "service serve (--http [--listen 127.0.0.1:8787] [--token <secret>] | --mcp) [--user-agent <value>]", {
    http: { type: "boolean" }, mcp: { type: "boolean" }, listen: { type: "string" }, token: { type: "string" }, "user-agent": { type: "string" },
  });
  if (!parsed) return;
  const { values, timeoutMs } = parsed;
  if ((values.http === true) === (values.mcp === true)) fail("choose exactly one of --http or --mcp");
  if (values.mcp && (values.listen !== undefined || values.token !== undefined)) fail("--listen and --token apply only to --http");
  if (values.mcp && values.json) fail("--json cannot be used with --mcp; stdout carries MCP messages");
  if (context.endpoint) fail("service serve runs without a Profile; use --repository <path-or-url> instead of --profile");
  const host = await HeadlessHost.load(requireRepository(context), userAgentOption(values)).catch((error: Error) => fail(error.message));
  const reload = () => void host.reload().catch(error => process.stderr.write(`[headless] reload status=failed error=${JSON.stringify((error as Error).message)}\n`));
  process.on("SIGHUP", reload);
  if (values.mcp) {
    await serveServiceMCP(undefined, timeoutMs, headlessBackend(host, timeoutMs));
    return;
  }
  const listen = String(values.listen ?? "127.0.0.1:8787");
  const separator = listen.lastIndexOf(":");
  const port = Number(listen.slice(separator + 1));
  if (separator <= 0 || !Number.isInteger(port) || port < 0 || port > 65535) fail("--listen requires <host>:<port>");
  const token = values.token === undefined ? process.env.OX_SERVICE_TOKEN : String(values.token);
  let server: ReturnType<typeof serveHTTP>;
  try { server = serveHTTP({ host, hostname: listen.slice(0, separator).replace(/^\[|\]$/g, ""), port, token, timeoutMs }); }
  catch (error) { fail((error as Error).message); }
  await new Promise<void>(resolve => {
    const stop = async () => {
      await host.drain(timeoutMs);
      await server.stop();
      resolve();
    };
    process.once("SIGINT", () => void stop());
    process.once("SIGTERM", () => void stop());
  });
}

async function mcp(args: string[], context: CliContext): Promise<void> {
  const parsed = options(args, "service mcp");
  if (!parsed) return;
  if (parsed.values.json) fail("--json cannot be used with service mcp; stdout carries MCP messages");
  await serveServiceMCP(context.endpoint, parsed.timeoutMs);
}

function options(args: string[], usage: string, config: ParseArgsOptionsConfig = {}, maximumPositionals = 0, defaultTimeout = 30000) {
  const { values, positionals } = parseArgs({
    args, strict: true, allowPositionals: true,
    options: { ...config, timeout: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log(`Usage: ox ${usage} [--json] [--timeout ${defaultTimeout}]`);
    return null;
  }
  if (positionals.length > maximumPositionals) fail(`unexpected argument: ${positionals[maximumPositionals]}`);
  const timeoutMs = values.timeout === undefined ? defaultTimeout : Number(values.timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail("--timeout requires a positive number");
  return { values: values as Record<string, string | boolean | undefined>, positionals, timeoutMs };
}

async function inputText(path: string): Promise<string> {
  return path === "-" ? Bun.stdin.text() : readFile(path, "utf8");
}

async function invoke(args: string[], context: CliContext): Promise<void> {
  const parsed = options(args, "service invoke <domain>:<action> [--args '{}'] [--args-file <path|->] [--session '<descriptor>' | --session-file <path|->] [--page-url <https-url>] [--approve] [--headless [--user-agent <value>]]", {
    args: { type: "string" }, "args-file": { type: "string" }, approve: { type: "boolean" }, headless: { type: "boolean" }, "user-agent": { type: "string" },
    session: { type: "string" }, "session-file": { type: "string" }, "page-url": { type: "string" },
  }, 1);
  if (!parsed) return;
  const { values, positionals, timeoutMs } = parsed;
  const target = positionals[0] ?? "";
  const separator = target.lastIndexOf(":");
  if (separator <= 0 || separator === target.length - 1) fail("expected <domain>:<action> (e.g. x.com:search)");
  if (values.args !== undefined && values["args-file"] !== undefined) fail("use either --args or --args-file, not both");
  if (values.session !== undefined && values["session-file"] !== undefined) {
    fail("use either --session or --session-file, not both");
  }
  if (values["args-file"] === "-" && values["session-file"] === "-") fail("stdin can supply only one input file");
  const headless = values.headless === true;
  if (headless && (values.session !== undefined || values["session-file"] !== undefined || values["page-url"] !== undefined)) {
    fail("--headless runs without sessions or pages; drop --session, --session-file, and --page-url");
  }
  if (headless && context.endpoint) fail("--headless runs without a Profile; use --repository <path-or-url> instead of --profile");
  if (!headless && values["user-agent"] !== undefined) fail("--user-agent applies only with --headless");
  let session: { id: string; label: string; url: string } | undefined;
  if (values.session !== undefined || values["session-file"] !== undefined) {
    const text = values["session-file"] !== undefined ? await inputText(String(values["session-file"])) : String(values.session);
    let descriptor: unknown;
    try { descriptor = JSON.parse(text); }
    catch (error) { fail(`invalid session JSON: ${(error as Error).message}`); }
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)
      || Object.keys(descriptor).sort().join(",") !== "id,label,url"
      || !Object.values(descriptor).every(value => typeof value === "string" && value.trim().length > 0)) {
      fail("session must be a listSessions descriptor with nonempty id, label, and url strings");
    }
    session = descriptor as typeof session;
  }
  const pageUrl = values["page-url"] === undefined ? undefined : String(values["page-url"]);
  if (pageUrl !== undefined) {
    let url: URL | undefined;
    try { url = new URL(pageUrl); }
    catch { fail("--page-url requires a public HTTPS URL"); }
    if (!url || url.protocol !== "https:" || url.username || url.password) fail("--page-url requires a public HTTPS URL without credentials");
  }
  const raw = values["args-file"] !== undefined ? await inputText(String(values["args-file"])) : String(values.args ?? "{}");
  let actionArgs: unknown;
  try { actionArgs = JSON.parse(raw); }
  catch (error) { fail(`invalid action arguments JSON: ${(error as Error).message}`); }
  if (headless) {
    const result = await invokeHeadless(requireRepository(context), { domain: target.slice(0, separator), action: target.slice(separator + 1),
      args: actionArgs, approved: values.approve === true, timeoutMs }, userAgentOption(values)).catch((error: Error) => fail(error.message));
    printResult(result);
    return;
  }
  const profile = createProfileServiceRuntime(context.endpoint);
  printResult(await profile.invoke({ domain: target.slice(0, separator), action: target.slice(separator + 1),
    args: actionArgs, session, pageUrl, approved: values.approve === true ? true : undefined, timeoutMs }));
}

async function evaluate(args: string[], context: CliContext): Promise<void> {
  const parsed = options(args, "service eval <domain> [<script> | --script <javascript> | --script-file <path|->]", {
    script: { type: "string" }, "script-file": { type: "string" },
  }, 2);
  if (!parsed) return;
  const { values, positionals, timeoutMs } = parsed;
  const domain = positionals[0] ?? fail("expected <domain>");
  const sources = [values.script, values["script-file"], positionals[1]].filter(value => value !== undefined);
  if (sources.length !== 1) fail("provide exactly one script or script file");
  const script = values["script-file"] !== undefined ? await inputText(String(values["script-file"])) : String(values.script ?? positionals[1]);
  if (!script.trim()) fail("script must not be empty");
  printResult(await createProfileServiceRuntime(context.endpoint).evaluate({ domain, script, timeoutMs }));
}

async function serviceOperation(args: string[], context: CliContext, operation: "reload" | "refreshAuth") {
  const name = operation === "reload" ? "reload" : "refresh-auth";
  const parsed = options(args, `service ${name} <domain>`, {}, 1);
  if (!parsed) return;
  const domain = parsed.positionals[0] ?? fail("expected <domain>");
  printResult(await createProfileServiceRuntime(context.endpoint)[operation]({ domain, timeoutMs: parsed.timeoutMs }));
}

async function reload(args: string[], context: CliContext): Promise<void> {
  await serviceOperation(args, context, "reload");
}

async function refreshAuth(args: string[], context: CliContext): Promise<void> {
  await serviceOperation(args, context, "refreshAuth");
}

export async function serviceStatus(args: string[], context: CliContext): Promise<void> {
  const parsed = options(args, "service list");
  if (!parsed) return;
  const result = await createProfileServiceRuntime(context.endpoint).status(parsed.timeoutMs);
  const services = (result.services ?? []) as Array<Record<string, unknown>>;
  if (parsed.values.json) {
    console.log(JSON.stringify(services, null, 2));
    return;
  }
  if (!services.length) {
    console.log("(no services)");
    return;
  }
  const width = Math.max(...services.map(service => String(service.domain ?? "").length));
  for (const service of services) {
    const domain = String(service.domain ?? "");
    const phase = String(service.phase ?? "unknown");
    const login = String(service.signIn ?? "unknown");
    const pages = Number(service.pageCount ?? 0);
    const active = Number(service.activeInvocations ?? 0);
    const queued = Number(service.queuedInvocations ?? 0);
    console.log(`${domain.padEnd(width + 2)}${phase} · auth ${login} · pages ${pages} · actions ${active} active/${queued} queued`);
  }
}

async function syncServices(args: string[], context: CliContext): Promise<void> {
  const parsed = options(args, "service sync", {}, 0, 60000);
  if (!parsed) return;
  const result = await createProfileServiceRuntime(context.endpoint).sync(parsed.timeoutMs);
  if (parsed.values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const changed = (result.changed as string[] | undefined) ?? [];
  console.log(`${terminalText("synced", [C.bold, C.sky])} head=${String(result.head).slice(0, 12)} services=${result.services}`);
  console.log(changed.length ? `${terminalText("reloaded:", [C.dim])} ${changed.join(", ")}` : terminalText("no service changes", [C.dim]));
}
