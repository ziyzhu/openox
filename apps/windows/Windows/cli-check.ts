import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { ProfileRPCClient } from "../../cli/src/profile-rpc.ts";
import { validateResult } from "../../../packages/protocol/src/index.ts";

type Target = { type: string; url: string; webSocketDebuggerUrl: string };
type Outcome = { status: number; stdout: string; stderr: string };
type Prompt = { id: string; prompt: string; options: string[] };

const args = parseArgs({ options: { electron: { type: "string" }, headless: { type: "boolean" }, "live-search": { type: "string" } } }).values;
const binary = args.electron ?? createRequire(import.meta.url)("electron") as string;
const repository = resolve(import.meta.dirname, "../../..");
const data = await mkdtemp(join(tmpdir(), "openox-cli-check-"));
const endpoint = await freeEndpoint();
let child: ChildProcess | undefined;
let output = "";
const failures: string[] = [];

async function freeEndpoint() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as { port: number }).port;
  await new Promise(done => probe.close(done));
  return "ws://127.0.0.1:" + port;
}

async function eventually<T>(read: () => Promise<T | undefined | false>, label: string, milliseconds = 30000): Promise<T> {
  const deadline = Date.now() + milliseconds;
  let last: unknown;
  while (Date.now() < deadline) {
    try { const value = await read(); if (value) return value; } catch (error) { last = error; }
    await wait(250);
  }
  throw new Error(`${label} timed out ${last instanceof Error ? last.message : ""}`);
}

function check(condition: unknown, label: string, evidence?: () => string) {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}`);
  if (condition) return;
  failures.push(label);
  if (evidence) console.log(evidence().slice(-4000));
}

function ox(...command: string[]): Outcome {
  try {
    const stdout = execFileSync("bun", ["apps/cli/src/ox.ts", ...command], { cwd: repository, encoding: "utf8", timeout: 180000,
      env: { ...process.env, OX_PROFILE_ENDPOINT: endpoint }, stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, stdout: stdout.trim(), stderr: "" };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, stdout: String(failure.stdout ?? "").trim(), stderr: String(failure.stderr ?? "").trim() };
  }
}

function annotate(level: "notice" | "error", text: string) {
  console.log(process.env.GITHUB_ACTIONS ? `::${level}::${text.replace(/\r?\n/g, " ")}` : `${level.toUpperCase()} ${text}`);
}

async function connect() {
  const target = await eventually(async () => {
    const port = (await readFile(join(data, "DevToolsActivePort"), "utf8")).split("\n")[0];
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Target[];
    return targets.find(item => item.type === "page" && item.url.startsWith("ox-app://"));
  }, "Electron DevTools");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(done => socket.addEventListener("open", done, { once: true }));
  const pending = new Map<number, (payload: { result?: { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string } } } }) => void>();
  let sequence = 0;
  socket.addEventListener("message", ({ data: message }) => {
    const payload = JSON.parse(String(message));
    pending.get(payload.id)?.(payload);
  });
  return <T>(name: string, input?: unknown) => new Promise<T>((resolveCall, reject) => {
    const id = ++sequence;
    pending.set(id, payload => {
      pending.delete(id);
      const exception = payload.result?.exceptionDetails;
      if (exception) reject(new Error(exception.exception?.description ?? "evaluation failed"));
      else resolveCall(payload.result?.result?.value as T);
    });
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `window.ox.invoke(${JSON.stringify(name)}, ${JSON.stringify(input ?? {})})`, awaitPromise: true, returnByValue: true } }));
  });
}

function send(conversation: string, text: string) {
  let outcome = ox("--conversation", conversation, "conversation", "send", text);
  for (let attempt = 0; outcome.status !== 0 && /needs attention/i.test(outcome.stdout + outcome.stderr) && attempt < 6; attempt += 1) {
    const inspected = ox("--conversation", conversation, "conversation", "inspect", "--pending", "--json");
    const prompt = (JSON.parse(inspected.stdout) as { pendingPrompt: Prompt | null }).pendingPrompt;
    if (!prompt) break;
    const allow = prompt.options.find(option => /^(allow|always allow|approve|continue)/i.test(option)) ?? prompt.options[0]!;
    console.log(`approval ${prompt.id} "${prompt.prompt}" -> ${allow}`);
    outcome = ox("--conversation", conversation, "conversation", "respond", "--prompt", prompt.id, allow);
  }
  return outcome;
}

function messages(conversation: string) {
  return ox("--conversation", conversation, "conversation", "inspect", "--messages", "--full", "--json").stdout;
}

function lastToolOutput(conversation: string) {
  const transcript = JSON.parse(messages(conversation)) as { messages: { type: string; toolResult?: { content: { text?: { text?: string } }[] } }[] };
  const result = transcript.messages.findLast(message => message.type === "toolResult")?.toolResult;
  const text = result?.content.map(block => block.text?.text ?? "").join("\n") ?? "";
  return text.slice(text.indexOf("Output:\n") >= 0 ? text.indexOf("Output:\n") + 8 : 0);
}

type SearchOutput = { results?: { service: string; items: unknown[] }[]; errors?: { service: string; code: string; message: string }[] };

function liveSearch(conversation: string, query: string) {
  const outcome = send(conversation, `execute\nreturn await ox.web.search(${JSON.stringify({ purpose: "Probe live search", query })});`);
  const text = lastToolOutput(conversation);
  let output: SearchOutput = {};
  try { output = JSON.parse(text) as SearchOutput; } catch { output = {}; }
  const results = output.results ?? [];
  annotate("notice", `ox.web.search "${query}" exit=${outcome.status} results=${results.map(page => `${page.service}(${page.items.length})`).join(",") || "none"}`);
  for (const error of output.errors ?? []) annotate("notice", `ox.web.search ${error.service} ${error.code}: ${error.message.slice(0, 300)}`);
  if (!results.length) annotate("error", `ox.web.search returned no results: ${text.slice(0, 1500)}`);
  check(results.some(page => page.items.length > 0), `ox.web.search "${query}" returns results from at least one domain`, () => text);
  check(!/\{query\}|%7Bquery%7D/i.test(messages(conversation)), "No unresolved search template reaches the transcript");
}

try {
  const flags = args.headless ? ["--no-sandbox", "--ozone-platform=headless", "--disable-gpu"] : [];
  child = spawn(binary, [...flags, "--remote-debugging-port=0", join(import.meta.dirname, "../dist/app"), "--smoke-fixture", "--profile-data=" + data],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, OX_PROFILE_LOOPBACK: "1", OX_PROFILE_ENDPOINT: endpoint } });
  child.stdout?.on("data", bytes => { output = (output + String(bytes)).slice(-24000); });
  child.stderr?.on("data", bytes => { output = (output + String(bytes)).slice(-24000); });
  const invoke = await connect();
  await eventually(() => invoke<{ profile?: { id: string } }>("snapshot").then(value => value?.profile), "Profile snapshot");
  await invoke("profileAllowConnections", { allowed: true });

  check(ox("profile", "describe").status === 0, "ox profile describe");
  check(/mock/i.test(ox("profile", "providers").stdout), "ox profile providers lists the Mock provider");
  check(ox("service", "list").status === 0, "ox service list");
  check(ox("conversation", "list").status === 0, "ox conversation list");
  const created = ox("conversation", "new", "--provider", "mock", "--model", "mock");
  const conversation = created.stdout.split("\n").at(-1)?.trim() ?? "";
  check(created.status === 0 && conversation, "ox conversation new");
  const hello = send(conversation, "reply\nhello from the CLI");
  check(hello.status === 0 && hello.stdout.includes("hello from the CLI"), "send waits for the reply");
  const executed = send(conversation, "execute\nreturn 40+2");
  const executedOutput = lastToolOutput(conversation);
  check(executed.status === 0 && executedOutput.trim() === "42", "execute runs JavaScript through the Mock model", () => executed.stdout + executed.stderr + executedOutput);
  const stamp = String(Date.now());
  const roundTrip = send(conversation, `execute\nawait ox.fs.write({ purpose: "Write probe", path: "cli-check.txt", content: "stamp-" + ${JSON.stringify(stamp)}.split("").reverse().join("") });\nreturn await ox.fs.read({ purpose: "Read probe", path: "cli-check.txt" });`);
  const reversed = "stamp-" + [...stamp].reverse().join("");
  const readBack = lastToolOutput(conversation);
  check(roundTrip.status === 0 && readBack.includes(reversed), "ox.fs write and read round trip", () => roundTrip.stdout + roundTrip.stderr + readBack);
  const queued = ox("--conversation", conversation, "conversation", "send", "--no-wait", "execute\nreturn 1");
  check(queued.status === 0 && queued.stdout.includes(conversation), "send --no-wait prints the conversation ID");
  await eventually(async () => !(JSON.parse(ox("--conversation", conversation, "conversation", "inspect", "--pending", "--json").stdout) as { isBusy: boolean }).isBusy, "Queued turn finished", 60000);

  const client = new ProfileRPCClient(endpoint);
  const description = await client.describe(5000);
  const selected = { conversationId: conversation };
  const parameters: Record<string, Record<string, unknown>> = { "conversations.open": selected, "conversations.view": selected, "conversations.usage": selected,
    "conversations.rename": { ...selected, title: "Renamed by the CLI" }, "conversations.pin": { ...selected, pinned: true }, "conversations.setServices": { ...selected, domains: [] },
    "profile.update": { memory: "Likes indigo" }, "agents.add": { name: "CLI check agent", endpoint: "ws://127.0.0.1:9" }, "agents.remove": { endpoint: "ws://127.0.0.1:9" }, "vm.call": { sessionId: conversation, function: "ox.fs.read", arguments: { path: "cli-check.txt", purpose: "Read" } }, "vm.eval": { script: "return 1" } };
  const exercised = ["conversations.new", "conversations.send", "conversations.respond", "conversations.stop", "conversations.delete", "conversations.branch", "conversations.edit",
    "conversations.retryFailed", "conversations.cancelQueued", "files.mount", "files.assign", "files.unmount", "files.download", "repositories.connectFolder", "repositories.disconnectFolder",
    "services.invoke", "services.evaluate", "services.reload", "services.refreshAuth", "agents.conversations", "conversations.repositoryStatus", "conversations.repositoryDiff",
    "conversations.repositorySwitch"];
  for (const method of description.methods) {
    if (exercised.includes(method)) continue;
    const result = await client.call(method, 15000, parameters[method] ?? {}).catch((error: Error) => error);
    check(!(result instanceof Error) && validateResult(method, result), `schema ${method}${result instanceof Error ? " " + result.message : ""}`);
  }

  type View = { title: string; status: string; agentName: string; blocks: { id: string; kind: { type: string; text?: string } }[]; pendingPrompt?: { id: string; requiresApp: boolean; options: string[] } };
  const view = (conversationId: string) => client.call("conversations.view", 15000, { conversationId }).then(({ data: value }) => value as unknown as View);
  const refusal = (method: Parameters<typeof client.call>[0], params: Record<string, unknown>) => client.call(method, 15000, params).then(() => "accepted", (error: Error) => error.message);
  const shown = await view(conversation);
  check(shown.title === "Renamed by the CLI" && shown.status === "read", "conversations.rename and view agree", () => JSON.stringify(shown).slice(0, 2000));
  const first = shown.blocks.find(block => block.kind.type === "userText")!;
  const branched = await client.call("conversations.branch", 15000, { conversationId: conversation, blockId: first.id });
  const branch = await view(String(branched.conversationId));
  check(branched.conversationId !== conversation && branch.blocks.length < shown.blocks.length && branch.blocks.length > 0, "conversations.branch keeps only the first exchange", () => JSON.stringify(branch));
  const edited = await client.call("conversations.edit", 15000, { conversationId: String(branched.conversationId), blockId: branch.blocks[0]!.id, text: "reply\nedited from the CLI" });
  const rerun = await eventually(() => view(String(edited.conversationId)).then(value => value.status === "read" && value), "Edited reply");
  check(JSON.stringify(rerun.blocks).includes("edited from the CLI") && !JSON.stringify(rerun.blocks).includes("hello from the CLI"), "conversations.edit replaces the message and reply", () => JSON.stringify(rerun));
  check((await refusal("conversations.retryFailed", { conversationId: String(edited.conversationId) })) === "the last reply did not fail", "conversations.retryFailed explains a reply that did not fail");
  check(/cannot branch from block/.test(await refusal("conversations.branch", { conversationId: conversation, blockId: crypto.randomUUID() })), "conversations.branch refuses an unknown block");
  check(/unknown service: nowhere\.example/.test(await refusal("conversations.setServices", { conversationId: conversation, domains: ["nowhere.example"] })), "conversations.setServices names an unknown service");
  const rich = await client.call("conversations.send", 15000, { conversationId: String(edited.conversationId), text: "reply\nread it", attachments: [{ name: "note.txt", data: Buffer.from("attached by the CLI").toString("base64") }] });
  check(rich.outcome === "queued", "conversations.send accepts an attachment", () => JSON.stringify(rich));
  const attached = await eventually(() => view(String(edited.conversationId)).then(value => value.status === "read" && JSON.stringify(value.blocks).includes("note.txt") && value), "Attachment sent");
  const attachment = JSON.stringify(attached.blocks).match(/"fileName":"([^"]+)"/)?.[1] ?? "";
  const downloads = await mkdtemp(join(tmpdir(), "openox-cli-download-"));
  const saved = ox("--conversation", String(edited.conversationId), "files", "download", "--attachment", attachment, "--output", join(downloads, "note.txt"));
  check(saved.status === 0 && await readFile(join(downloads, "note.txt"), "utf8") === "attached by the CLI", "ox files download saves an attachment", () => saved.stdout + saved.stderr);
  const written = ox("--conversation", conversation, "vm", "call", "ox.fs.write", "--args", JSON.stringify({ path: "from-vm.txt", purpose: "Write", content: "0123456789" }));
  check(written.status === 0, "ox vm call runs one function", () => written.stdout + written.stderr);
  const text = "0123456789".repeat(90000);
  await client.call("conversations.send", 15000, { conversationId: String(edited.conversationId), text: "reply\nread it all", attachments: [{ name: "large.txt", data: Buffer.from(text).toString("base64") }] });
  const grown = await eventually(() => view(String(edited.conversationId)).then(value => value.status === "read" && JSON.stringify(value.blocks).includes("large.txt") && value), "Large attachment sent");
  const largeID = JSON.stringify(grown.blocks).match(/"fileName":"([^"]*large[^"]*)"/)?.[1] ?? "";
  const pieces = ox("--conversation", String(edited.conversationId), "files", "download", largeID, "--output", join(downloads, "large.txt"));
  check(pieces.status === 0 && await readFile(join(downloads, "large.txt"), "utf8") === text, "ox files download joins several pieces", () => pieces.stdout + pieces.stderr);
  await rm(downloads, { recursive: true, force: true });
  await client.call("conversations.delete", 15000, { conversationId: String(edited.conversationId) });
  check(/unknown conversation|not found|unavailable/i.test(await refusal("conversations.view", { conversationId: String(edited.conversationId) })), "conversations.delete removes the conversation");

  ox("--conversation", conversation, "conversation", "send", "--no-wait", `execute\nreturn await ox.user.input({ purpose: "Ask", body: "Who?", fields: [{ name: "person", label: "Person" }] })`);
  const answered = new Set<string>();
  const form = await eventually(async () => {
    const prompt = (JSON.parse(ox("--conversation", conversation, "conversation", "inspect", "--pending", "--json").stdout) as { pendingPrompt?: Prompt & { fields?: { name: string }[] } }).pendingPrompt;
    if (prompt?.fields) return prompt;
    if (prompt && !answered.has(prompt.id) && prompt.options.includes("Allow")) {
      answered.add(prompt.id);
      ox("--conversation", conversation, "conversation", "respond", "Allow", "--prompt", prompt.id);
    }
    return undefined;
  }, "Form question", 60000);
  const filled = ox("--conversation", conversation, "conversation", "respond", JSON.stringify({ person: "Indigo" }), "--prompt", form.id);
  await eventually(async () => lastToolOutput(conversation).includes("Indigo"), "Form answer", 30000);
  check(filled.status === 0, "ox conversation respond fills in a plain form", () => filled.stdout + filled.stderr);

  const runtime = ox("vm", "inspect");
  check(runtime.status === 0 && /windows desktop/.test(runtime.stdout) && /temporary/.test(runtime.stdout), "ox vm inspect", () => runtime.stdout + runtime.stderr);
  const functions = ox("vm", "functions");
  check(functions.status === 0 && functions.stdout.includes("ox.fs.read"), "ox vm functions", () => functions.stdout + functions.stderr);
  const help = ox("vm", "help", "ox.fs.read");
  check(help.status === 0 && help.stdout.includes("ox.fs.read"), "ox vm help", () => help.stdout + help.stderr);
  check(/unknown VM function/.test(ox("vm", "help", "ox.nothing").stderr), "ox vm help refuses an unknown function");
  const skills = ox("vm", "skills");
  check(skills.status === 0 && skills.stdout.length > 0, "ox vm skills", () => skills.stdout + skills.stderr);
  const evaluated = ox("vm", "eval", "--script", "console.log('from the log'); return 40 + 2");
  check(evaluated.status === 0 && evaluated.stdout.includes("42"), "ox vm eval", () => evaluated.stdout + evaluated.stderr);
  const broken = ox("vm", "eval", "--script", "console.log('before'); throw new Error('broken on purpose')");
  check(broken.status !== 0 && /broken on purpose/.test(broken.stderr + broken.stdout), "ox vm eval reports a script error", () => broken.stdout + broken.stderr);

  const updated = ox("profile", "update", "--name", "CLI Profile");
  check(updated.status === 0 && updated.stdout.includes("CLI Profile"), "ox profile update renames the Profile", () => updated.stdout + updated.stderr);
  check(/No Profile updates|Usage/i.test(await refusal("profile.update", {})), "profile.update needs a change");
  check(ox("files", "list").status === 0, "ox files list");
  const repositories = ox("repository", "list");
  check(repositories.status === 0, "ox repository list", () => repositories.stdout + repositories.stderr);
  check(/unknown service: nowhere\.example/.test(ox("service", "refresh-auth", "nowhere.example").stderr), "ox service refresh-auth names an unknown service");
  await client.call("conversations.open", 15000, selected);
  const { services } = await client.call("services.list", 15000, {}) as unknown as { services: { domain: string; actions?: { id: string }[] }[] };
  const native = services.find(service => service.domain.startsWith("device:"))!;
  const denied = await refusal("services.invoke", { domain: native.domain, action: native.actions?.[0]?.id ?? "", approve: false });
  check(/denied/i.test(denied), "services.invoke respects a refusal", () => denied);
  if (args["live-search"]) {
    const site = ox("service", "eval", "bing.com", "--script", "return location.hostname");
    check(site.status === 0 && /bing\.com/.test(site.stdout), "ox service eval runs on the service page", () => site.stdout + site.stderr);
    const reloaded = ox("service", "reload", "bing.com");
    check(reloaded.status === 0 && /bing\.com/.test(reloaded.stdout), "ox service reload", () => reloaded.stdout + reloaded.stderr);
    const invoked = ox("service", "invoke", "bing.com:search", "--args", JSON.stringify({ query: args["live-search"] }), "--approve");
    check(invoked.status === 0 && invoked.stdout.includes("http"), "ox service invoke runs an action", () => invoked.stdout + invoked.stderr);
    const access = ox("service", "refresh-auth", "bing.com");
    check(access.status === 0, "ox service refresh-auth", () => access.stdout + access.stderr);
  }

  type Logs = { logs: { seq: number; category: string; level: string; message: string; conversation?: string; request?: string }[]; nextCursor?: string; hasMore?: boolean };
  const logs = (params: Record<string, unknown>) => client.call("logs.list", 15000, params) as unknown as Promise<Logs>;
  const newest = await logs({ limit: 5 });
  const older = await logs({ limit: 5, cursor: newest.nextCursor });
  check(newest.logs.length === 5 && newest.hasMore && older.logs.length === 5 && older.logs.at(-1)!.seq < newest.logs[0]!.seq, "logs.list pages backwards", () => JSON.stringify({ newest, older }));
  check(/changed filters/.test(await refusal("logs.list", { limit: 5, cursor: newest.nextCursor, level: "error" })), "logs.list refuses a cursor with other filters");
  const agent = await logs({ category: "Agent", query: "profilerpc" });
  check(agent.logs.length > 0 && agent.logs.every(row => row.category === "Agent" && /profilerpc/i.test(row.message)), "logs.list filters by category and text", () => JSON.stringify(agent).slice(0, 2000));
  const request = agent.logs.find(row => row.request)?.request;
  check(request && (await logs({ request })).logs.length > 0, "logs.list filters by request");
  const own = ox("--conversation", conversation, "conversation", "logs", "--tail", "5");
  check(own.status === 0 && own.stdout.length > 0, "ox conversation logs", () => own.stdout + own.stderr);
  check(ox("profile", "logs", "--triage").status === 0, "ox profile logs --triage");
  client.close();

  const upgrade = await new Promise<number>(done => {
    const request = httpRequest(endpoint.replace("ws:", "http:"), { headers: { Connection: "Upgrade", Upgrade: "websocket", Origin: "https://example.com",
      "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    request.on("response", response => { response.resume(); done(response.statusCode ?? 0); });
    request.on("upgrade", (_response, socket) => { socket.destroy(); done(101); });
    request.on("error", () => done(0));
    request.end();
  });
  check(upgrade === 403, `WebSocket upgrade with an Origin header is refused (status ${upgrade})`);

  if (args["live-search"]) liveSearch(conversation, args["live-search"]);

  await invoke("profileAllowConnections", { allowed: false });
  check(ox("profile", "describe").status !== 0, "Allow Connections off blocks the CLI");
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
  console.error(error);
} finally {
  if (child?.exitCode === null) {
    child.kill();
    await Promise.race([once(child, "exit"), wait(5000)]);
  }
  if (failures.length) {
    console.error(output);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, failures.map(item => `- ${item}\n`).join(""));
  }
  await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
if (failures.length) {
  console.error(`FAIL Windows CLI check: ${failures.join("; ")}`);
  process.exit(1);
}
console.log("PASS Windows CLI check");
