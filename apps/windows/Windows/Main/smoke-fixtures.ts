import { app, session, shell, type Session } from "electron";
import { randomUUID } from "node:crypto";
import dns from "node:dns";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { Log, errorText } from "../../Diagnostics/Logging";
import { modelChoice, Providers } from "./providers";
import { ProfileMigrator } from "../../Runtime/Storage/ProfileMigrator";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { jsonWrite, readJson } from "../../Runtime/Storage/StorageRoot";

const routedAddress = "93.184.215.14";
const hopHeaders = new Set(["connection", "content-length", "host", "keep-alive", "transfer-encoding", "upgrade"]);
const fixtureHost = (host: string | null | undefined) => !!host && /\.example\.?$/i.test(host);

function fixtureServer(root: string) {
  let origin: URL | undefined;
  return () => {
    if (origin) return origin;
    try { origin = new URL(JSON.parse(readFileSync(join(root, "web-fixture.json"), "utf8"))); }
    catch (error) { throw new Error("The smoke web fixture is unavailable. " + errorText(error)); }
    Log.app.info(`Smoke.network origin=${origin.origin}`);
    return origin;
  };
}

function routeNodeRequests(server: () => URL) {
  const secureRequest = https.request;
  https.request = ((...args: unknown[]) => {
    const [first, second] = args;
    const address = typeof first === "string" || first instanceof URL ? new URL(first) : undefined;
    const options = ((address ? typeof second === "object" ? second : undefined : first) ?? {}) as https.RequestOptions;
    const host = options.hostname ?? options.host?.replace(/:\d+$/, "") ?? address?.hostname;
    if (!fixtureHost(host)) return Reflect.apply(secureRequest, https, args);
    const target = server();
    const callback = args.find(item => typeof item === "function") as ((response: http.IncomingMessage) => void) | undefined;
    return http.request({ method: options.method, headers: options.headers, signal: options.signal, timeout: options.timeout, agent: false,
      hostname: target.hostname, port: target.port, path: options.path ?? (address ? address.pathname + address.search : "/") }, callback);
  }) as typeof https.request;
  const lookup = dns.lookup;
  dns.lookup = ((hostname: string, ...rest: unknown[]) => {
    if (!fixtureHost(hostname)) return Reflect.apply(lookup, dns, [hostname, ...rest]);
    const done = rest.at(-1) as (error: null, address: string | dns.LookupAddress[], family?: number) => void;
    const all = typeof rest[0] === "object" && (rest[0] as dns.LookupOptions).all;
    process.nextTick(() => all ? done(null, [{ address: routedAddress, family: 4 }]) : done(null, routedAddress, 4));
  }) as typeof dns.lookup;
}

function routeBrowserRequests(server: () => URL) {
  const routed = new WeakSet<Session>();
  const route = (partition: Session) => {
    if (routed.has(partition)) return;
    routed.add(partition);
    const resolveHost = partition.resolveHost.bind(partition);
    partition.resolveHost = (host, options) => fixtureHost(host)
      ? Promise.resolve({ endpoints: [{ address: routedAddress, family: "ipv4" as const }] }) : resolveHost(host, options);
    partition.protocol.handle("https", async request => {
      const url = new URL(request.url);
      if (!fixtureHost(url.hostname)) return partition.fetch(request, { bypassCustomProtocolHandlers: true });
      const headers = [...request.headers].filter(([name]) => !hopHeaders.has(name.toLowerCase()));
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
      return fetch(new URL(url.pathname + url.search, server()), { method: request.method, headers, body, redirect: "manual" });
    });
  };
  app.on("session-created", route);
  void app.whenReady().then(() => route(session.defaultSession));
}

export const SmokeFixtures = {
  routeNetwork(root: string) {
    const server = fixtureServer(root);
    routeNodeRequests(server);
    routeBrowserRequests(server);
    Log.app.info(`Smoke.network routed hosts=*.example root=${root}`);
  },

  backgrounded(root: string) {
    return existsSync(join(root, "background-fixture.json"));
  },

  holdDesktopWindows() {
    shell.openPath = async path => { Log.app.info(`Smoke.shell held openPath=${path}`); return ""; };
    shell.showItemInFolder = path => { Log.app.info(`Smoke.shell held showItemInFolder=${path}`); };
    shell.openExternal = async url => { Log.app.info(`Smoke.shell held openExternal=${url}`); };
  },

  chatGPT(root: string): typeof fetch {
    return Object.assign(async (...[input, init]: Parameters<typeof fetch>) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://api.openai.com" && url.pathname === "/v1/responses") {
        if (new Headers(init?.headers).get("authorization") !== "Bearer offline-token") return new Response(null, { status: 401 });
        const reply = "The ChatGPT plan fixture replied from the normal conversation.";
        const item = { id: "msg_openox_fixture", type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }] };
        const events = [
          { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: reply },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id: "resp_openox_fixture", status: "completed", output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ];
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      }
      const fixture = await readJson<Record<string, unknown>>(join(root, "chatgpt-oauth-fixture.json"), {});
      const form = new URLSearchParams(String(init?.body));
      if (url.pathname === "/api/accounts/oauth/token" && form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "offline-request-refresh") {
        return Response.json({ access_token: "offline-verification-renewed", token_type: "Bearer", expires_in: 3600 });
      }
      if (url.pathname === "/api/accounts/oauth/token" && (form.get("code") !== "offline-code" ||
        form.get("resource") !== "https://api.openai.com/v1" || form.get("client_id") !== "offline-client" || !form.get("code_verifier"))) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Object.hasOwn(fixture, url.pathname) ? Response.json(fixture[url.pathname]) : new Response(null, { status: 404 });
    }, { preconnect() {} }) as typeof fetch;
  },

  async verifyProfileMigration(root: string) {
    const states = Object.fromEntries(["2026-11-29-authenticate-skill", "2026-10-14-internal-profile-state", "2026-10-05-pi-durable", "2026-07-12-ids", "2099-01-01-future", "windows-preview-1"]
      .map(version => [version, ProfileMigrator.state(version)]));
    const folder = await mkdtemp(join(tmpdir(), "ox-migration-fixture-"));
    const write = async (path: string, text: string) => { await mkdir(join(folder, path, ".."), { recursive: true }); await writeFile(join(folder, path), text); };
    try {
      const config = { id: "8F1E2D3C-4B5A-4978-8695-A4B3C2D1E0F9", version: "2026-10-14-internal-profile-state", createdAt: "2026-10-14T00:00:00Z" };
      await write(".ox/profile.json", JSON.stringify(config));
      await write(".ox/state.sqlite", "");
      await write("SOUL.md", `Answer in French.
`);
      await write("MEMORY.md", `# Memory
`);
      await write("skills/farm/SKILL.md", `---
name: farm
description: Farm things
---
Do the farming.
`);
      await write("skills/farm/references/notes.md", "notes");
      await write("skill-selections.json", JSON.stringify({ version: 1, sources: { farm: "user", other: "system" } }));
      await ProfileMigrator.migrate(folder, config);
      const read = (path: string) => readFile(join(folder, path), "utf8").catch(() => null);
      const upgraded = { version: JSON.parse((await read(".ox/profile.json"))!).version, memory: await read("MEMORY.md"), archive: await read(".ox/legacy-soul.md"),
        soul: await read("SOUL.md"), skill: await read("skills/user-farm/SKILL.md"), notes: await read("skills/user-farm/references/notes.md"),
        oldSkill: await read("skills/farm/SKILL.md"), selections: JSON.parse((await read("skill-selections.json"))!).sources };
      await write("skills/authenticate/SKILL.md", `---
name: authenticate
description: Mine
---
Mine.
`);
      await write("skills/user-authenticate/SKILL.md", `---
name: user-authenticate
description: Other
---
Other.
`);
      const conflict = await ProfileMigrator.migrate(folder, { ...config, version: "2026-11-24-farm-skill" }).then(() => "migrated", error => String(error));
      await write("state.sqlite", "");
      const unfinished = await ProfileMigrator.migrate(folder, { ...config, version: "2026-11-24-farm-skill" }).then(() => "migrated", error => String(error));
      await jsonWrite(join(root, "profile-migration.json"), { states, upgraded, conflict, unfinished, kept: await read("skills/authenticate/SKILL.md") });
    } finally { await rm(folder, { recursive: true, force: true }); }
  },

  async verifyChatGPTTransport(root: string, deviceRoot: string, deviceID: string, chatGPT: typeof fetch) {
    const probe = new Providers(join(deviceRoot, "transport-fixture"), deviceID, true, chatGPT);
    const current = probe.definition("chatgpt");
    const { wireID: _wire, options: _options, ...template } = current.models.find(item => item.id === "gpt-6-sol@fast")!;
    await probe.save({ ...current, models: [...current.models, { ...template, id: "gpt-6.2-sol", name: "GPT-6.2 Sol" }] });
    const added = probe.models.getModel("chatgpt", "gpt-6.2-sol");
    if (!added || !modelChoice(added).thinkingLevels?.includes("high") || !probe.models.getModel("chatgpt", "gpt-6-sol@fast")) {
      throw new Error("Adding a ChatGPT model through a provider update lost the new model or the Fast variants.");
    }
    const model = probe.models.getModel("chatgpt", "gpt-6-sol@fast")!;
    const sessionId = randomUUID();
    await probe.vault.modify("chatgpt", async () => ({ type: "oauth", access: "offline-verification", refresh: "offline-request-refresh", expires: Date.now() + 3600_000,
      scopes: ["resource.invoke", "chatgpt.tokens.use.direct"], clientId: "request-fixture", subject: "request-fixture" }));
    try {
      let requests = 0;
      const finished = await probe.models.completeSimple(model, { systemPrompt: "Verify Ox instructions", messages: [{ role: "user", content: "Verify request", timestamp: Date.now() }],
        tools: [{ name: "fixture", description: "Verify namespace", parameters: { type: "object", properties: {} } }] }, {
        sessionId, temperature: 0.5, cacheRetention: "long", maxTokens: 1000, reasoning: "high",
        fetch: Object.assign(async (...[input, init]: Parameters<typeof fetch>) => {
          const target = input instanceof Request ? input.url : String(input);
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body));
          requests++;
          if (headers.get("authorization") === "Bearer offline-verification") return Response.json({ error: "expired" }, { status: 401 });
          await jsonWrite(join(root, "chatgpt-request.json"), { target, session: headers.get("x-session-id") === sessionId, requests,
            authorized: headers.get("authorization") === "Bearer offline-verification-renewed", body });
          return new Response('{"error":{"message":"Offline verification"}}', { status: 400, headers: { "Content-Type": "application/json" } });
        }, { preconnect() {} }),
      });
      if (!finished.errorMessage?.includes("Offline verification")) throw new Error(finished.errorMessage ?? "The fixture request did not reach the offline adapter.");
    } finally { await probe.vault.delete("chatgpt"); }
  },
};
