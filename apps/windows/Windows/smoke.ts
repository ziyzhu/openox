import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTCPServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import yazl from "yazl";
import { WebSocket as ProfileSocket } from "ws";
import { ProfileRPCClient } from "../../cli/src/profile-rpc.ts";
import type { Conversation } from "./Shared/contracts";

const require = createRequire(import.meta.url);
const args = parseArgs({ options: { electron: { type: "string" }, screenshots: { type: "string" }, headless: { type: "boolean" } } }).values;
const binary = args.electron ?? require("electron") as string;
const data = await mkdtemp(join(tmpdir(), "openox-desktop-smoke-"));
const profilePortProbe = createTCPServer();
profilePortProbe.listen(0, "127.0.0.1");
await once(profilePortProbe, "listening");
const profileEndpoint = "ws://127.0.0.1:" + (profilePortProbe.address() as { port: number }).port;
await new Promise<void>(resolve => profilePortProbe.close(() => resolve()));
const screenshots = args.screenshots && resolve(args.screenshots);
if (screenshots) await mkdir(screenshots, { recursive: true });
let output = "";
let child: ChildProcess | undefined;
let mcpFixture: ReturnType<typeof createServer> | undefined;
let fixtureGrant: string | undefined;
async function eventually<T>(operation: () => Promise<T | false | undefined>, label: string, deadlineMs = 25000): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  let error: unknown;
  while (Date.now() < deadline) {
    try { const result = await operation(); if (result) return result; }
    catch (failure) { error = failure; }
    await wait(120);
  }
  throw new Error(label + " timed out" + (error instanceof Error ? ". " + error.message : ""));
}

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function pdfFixture(japanese = false) {
  const stream = (drawing: string) => `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`;
  const objects = japanese ? ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPro-Regular /Encoding /90ms-RKSJ-H /DescendantFonts [5 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPro-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 4 >> /DW 1000 >>",
    stream("BT /F1 18 Tf 50 700 Td <93FA967B> Tj ET")] :
    ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    ...[6, 7].map(content => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents ${content} 0 R >>`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", stream("BT /F1 17 Tf 50 700 Td (Web PDF fixture) Tj ET"), stream("BT /F1 17 Tf 50 700 Td (Second PDF page) Tj ET")];
  let data = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, value] of objects.entries()) {
    offsets.push(data.length);
    data += `${index + 1} 0 obj\n${value}\nendobj\n`;
  }
  const crossReference = data.length;
  data += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) data += `${String(offset).padStart(10, "0")} 00000 n \n`;
  data += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${crossReference}\n%%EOF\n`;
  return Buffer.from(data, "ascii");
}

async function debugTargets() {
  const port = (await readFile(join(data, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0];
  return await (await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(1500) })).json() as
    { id: string; type: string; url: string; webSocketDebuggerUrl: string }[];
}

async function connectDebugger(address: string) {
  const socket = new WebSocket(address);
  await Promise.race([once(socket, "open"), wait(5000).then(() => { throw new Error("Could not attach to Electron DevTools"); })]);
  let sequence = 0;
  const pending = new Map<number, (result: unknown) => void>();
  socket.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(String(data));
    if (typeof packet.id !== "number") return;
    pending.get(packet.id)?.(packet);
    pending.delete(packet.id);
  });
  const send = <T>(method: string, params: object = {}): Promise<T> => {
    const id = ++sequence;
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error(method + " timed out")); }, 10000);
      pending.set(id, value => {
        clearTimeout(timeout);
        const message = value as { result: T; error?: { message: string } };
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  };
  const evaluate = async <T>(expression: string) => {
    const value = await send<{ result: { value?: T }; exceptionDetails?: { exception?: { description?: string }; text: string } }>(
      "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true },
    );
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text);
    return value.result.value as T;
  };
  return { evaluate, send, socket };
}

async function launch() {
  const portFile = join(data, "DevToolsActivePort");
  await rm(portFile, { force: true });
  const flags = args.headless ? ["--no-sandbox", "--ozone-platform=headless", "--disable-gpu"] : [];
  child = spawn(binary, [...flags, "--remote-debugging-port=0", join(import.meta.dirname, "../dist/app"), "--smoke-fixture", "--profile-data=" + data], {
    stdio: ["ignore", "pipe", "pipe"], windowsHide: false, env: { ...process.env, OX_PROFILE_LOOPBACK: "1", OX_PROFILE_ENDPOINT: profileEndpoint },
  });
  child.stdout?.on("data", bytes => { output = (output + String(bytes)).slice(-24000); });
  child.stderr?.on("data", bytes => { output = (output + String(bytes)).slice(-24000); });
  child.on("error", error => { output += String(error); });
  const target = await eventually(async () => (await debugTargets()).find(item => item.type === "page" && item.url === "ox-app://desktop/index.html"), "Electron DevTools");
  const { evaluate, send, socket } = await connectDebugger(target.webSocketDebuggerUrl);
  const screenshot = async (name: string, settleAnimations = true) => {
    if (!screenshots) return;
    try {
      if (settleAnimations) await evaluate(`Promise.race([(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await Promise.allSettled(document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished));
      })(), new Promise(resolve => setTimeout(resolve, 2500))])`);
      const capture = await send<{ data: string }>("Page.captureScreenshot", { format: "png" });
      await writeFile(join(screenshots, name + ".png"), Buffer.from(capture.data, "base64"));
    } catch (error) { throw new Error("Screenshot " + name + " failed", { cause: error }); }
  };
  const setViewport = (width: number, height: number) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  return { evaluate, send, screenshot, setViewport, close: async () => {
    try { await send("Browser.close"); } catch {} finally { socket.close(); }
    if (child && child.exitCode === null) await Promise.race([once(child, "exit"), wait(4000)]);
    if (child?.exitCode === null) { child.kill(); await Promise.race([once(child, "exit"), wait(4000)]); }
    child = undefined;
  } };
}

try {
  const app = await launch();
  await app.setViewport(1120, 790);
  await eventually(() => app.evaluate<boolean>("document.body.innerText.includes('A few things to know')"), "Onboarding");
  await app.screenshot("onboarding");
  await app.evaluate("document.querySelector('.onboarding button').click()");
  await eventually(() => app.evaluate<boolean>("!!document.querySelector('textarea[aria-label=Message]')"), "Conversation workspace");
  const appCall = (name: string, input?: unknown) => "window.ox.invoke(" + JSON.stringify(name) + "," + (input === undefined ? "undefined" : JSON.stringify(input)) + ")";
  const clickSheet = async (label: string, desktop = app) => {
    const find = `[...document.querySelectorAll(":is(dialog[open],.settings-page,.popover) button:not(:disabled)")].find(button => button.innerText.trim() === ${JSON.stringify(label)} || button.querySelector(":scope > span > b")?.innerText === ${JSON.stringify(label)})`;
    await eventually(() => desktop.evaluate<boolean>(`!!(${find})`), label + " button");
    await desktop.evaluate(`(${find}).click()`);
  };
  const enter = async (text: string) => {
    await app.evaluate(`(() => {
      const input = document.querySelector('textarea[aria-label=Message]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new InputEvent("input",{ bubbles:true, inputType:"insertText" }));
    })()`);
    await eventually(() => app.evaluate<boolean>("!!document.querySelector('[aria-label=\"Send message\"]:enabled')"), "Send button");
    await app.evaluate("document.querySelector('[aria-label=\"Send message\"]').click()");
  };
  const scenario = (title: string, source: string) => title + "\n<intent>execute\n" + source + "\n</intent>";
  const readyReply = "## Windows is ready\n\nThe local verification response is streaming.\n\n- Conversations are stored in your Profile.\n- This **formatted response** renders as Markdown.\n\n```text\nOpenOx Windows\n```";
  const executed = async (desktop: typeof app, id: string, label: string, deadlineMs = 45000) => {
    const settled = await eventually(async () => {
      const value = await desktop.evaluate<Conversation>(appCall("conversation", { id }));
      const turn = value.messages.slice(value.messages.findLastIndex(message => message.role === "user") + 1);
      const tool = turn.findLast(message => message.role === "tool");
      const reply = turn.findLast(message => message.role === "assistant" && message.text);
      return !value.running && tool && reply && { value, tool, reply };
    }, label, deadlineMs);
    const { tool, reply } = settled;
    assert(tool.action === "Run Mock scenario" && tool.text.startsWith("Script completed") && reply.text === "(mock) Execution finished.", label + " failed: " + tool.text);
    const result = tool.text.slice(tool.text.indexOf("Output:\n") + "Output:\n".length);
    return { conversation: settled.value, result, json: <T>() => JSON.parse(result) as T };
  };
  const currentProfile = await app.evaluate<{ profile: { id: string; name: string }; allowsConnections: boolean; selectedModel: { id: string; provider: string } }>(appCall("snapshot"));
  const profileRPC = new ProfileRPCClient(profileEndpoint);
  try {
    assert(!currentProfile.allowsConnections, "Profile access started without user opt-in");
    let disabled = false;
    try { await profileRPC.describe(500); } catch { disabled = true; }
    assert(disabled, "The disabled Profile accepted CLI connections");
    await app.evaluate(`document.querySelector('button[aria-label="Settings"]').click()`);
    await clickSheet(currentProfile.profile.name);
    const toggle = `document.querySelector('input[aria-label="Allow Connections"]')`;
    await eventually(() => app.evaluate<boolean>(`!!${toggle}`), "Profile connection setting");
    await app.evaluate(`${toggle}.click()`);
    const described = await eventually(() => profileRPC.describe(1200), "Shared Ox CLI Profile description");
    assert(described.profile?.id === currentProfile.profile.id && described.methods.includes("profile.inspect"), "Profile description returned the wrong active scope");
    const inspected = await profileRPC.call("profile.inspect", 3000);
    assert(typeof inspected.memory === "string", "CLI Profile inspection did not return memory");
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const peer = new ProfileSocket(profileEndpoint, { origin: "https://example.com", handshakeTimeout: 3000 });
      peer.on("error", reject);
      peer.once("open", () => { peer.terminate(); reject(new Error("A browser Origin connected to the Profile")); });
      peer.once("unexpected-response", (_request, response) => { resolve(response.statusCode); peer.terminate(); });
    });
    assert(status === 403, "A browser Origin did not receive the expected denial");
    const separate = await app.evaluate<{ profile: { id: string }; allowsConnections: boolean }>(appCall("profileCreate", { name: "RPC scope fixture" }));
    assert(separate.profile.id !== currentProfile.profile.id && !separate.allowsConnections, "Profile opt-in leaked into another Profile");
    let disconnected = false;
    try { await profileRPC.describe(800); } catch { disconnected = true; }
    assert(disconnected, "The CLI retained its old Profile connection after a switch");
    const restoredAccess = await app.evaluate<{ allowsConnections: boolean }>(appCall("profileSwitch", { id: currentProfile.profile.id }));
    assert(restoredAccess.allowsConnections, "The original Profile’s opt-in was not restored");
    assert((await eventually(() => profileRPC.describe(1200), "Reconnect to the original Profile")).profile?.id === currentProfile.profile.id,
      "The CLI connected to the wrong Profile after switching back");
    const rollback = await app.evaluate<string>(`${appCall("profileCreate", { name: "Rollback check" })}.then(() => "switched", error => String(error))`);
    assert(rollback.includes("Smoke restore failure"), "A failed Profile restore did not report its error");
    const afterRollback = await app.evaluate<{ profile: { id: string }; allowsConnections: boolean }>(appCall("snapshot"));
    const rolledJournal = JSON.parse(await readFile(join(data, "desktop.json"), "utf8")) as { active: string; profiles: { name: string }[] };
    assert(afterRollback.profile.id === currentProfile.profile.id && afterRollback.allowsConnections && rolledJournal.active === currentProfile.profile.id &&
      !rolledJournal.profiles.some(item => item.name === "Rollback check"), "A failed Profile switch left the app or its journal half switched");
    assert((await eventually(() => profileRPC.describe(1200), "CLI after a failed switch")).profile?.id === currentProfile.profile.id,
      "The CLI lost the original Profile after a failed switch");
    const malformed = await app.evaluate<string>(`window.ox.invoke("stop", { id: 5 }).then(() => "accepted", error => error.message)`);
    assert(malformed === "Invalid desktop request: stop.id must be text", "Main accepted a malformed desktop request: " + malformed);
    const call = (method: string, params?: Record<string, unknown>) => profileRPC.call("conversations." + method, 15000, params);
    const rejects = async (operation: Promise<unknown>, description: string) => {
      const result = await operation.then(value => ({ value }), () => undefined);
      assert(!result, description + ": " + JSON.stringify(result?.value));
    };
    assert(!(await call("get")).data, "The CLI reported an active conversation in a new Profile");
    const { selectedModel } = currentProfile;
    const fresh = await call("new", { providerId: selectedModel.provider, modelId: selectedModel.id });
    const id = String(fresh.conversationId);
    const assistantText = (data: unknown) => ((data as { messages: { type: string; assistant?: { content: { type: string; text?: { text: string } }[] } }[] }).messages)
      .flatMap(message => message.type === "assistant" ? message.assistant!.content.flatMap(part => part.text ? [part.text.text] : []) : []);
    const toolText = (data: unknown) => ((data as { messages: { type: string; toolResult?: { isError: boolean; content: { text?: { text: string } }[] } }[] }).messages)
      .flatMap(message => message.type === "toolResult" && !message.toolResult!.isError ? message.toolResult!.content.flatMap(part => part.text ? [part.text.text] : []) : []);
    const completed = await call("send", { text: "reply\n" + readyReply });
    assert(completed.conversationId === id && completed.outcome === "completed" && completed.text === readyReply,
      "The CLI could not wait for its specific durable model response");
    const toolTurn = await call("send", { conversationId: id, text: "execute\nconsole.log(\"Fixture console line\");\nreturn [\"Fixture\", \"tool\", \"result\"].join(\" \");" });
    const toolTranscript = toolText((await call("get", { conversationId: id })).data).join("\n");
    assert(toolTurn.outcome === "completed" && toolTurn.text === "(mock) Execution finished." &&
      toolTranscript.includes("Fixture tool result") && toolTranscript.includes("<console_output>\nFixture console line"),
      "The CLI did not run the execute tool or omitted its output: " + JSON.stringify(toolTurn));
    const childSource = "return \"Child chose \" + await ox.user.choose({purpose:\"Choose a fixture color\",body:\"Choose for the delegated turn\",options:[\"Indigo\",\"Amber\"]});";
    const delegated = await call("send", { conversationId: id, text: "execute\n" + `const child = await ox.conversation.start({purpose:"Delegate test",title:"Fixture child",prompt:${JSON.stringify("execute\n" + childSource)}});
const state = await ox.conversation.wait({purpose:"Wait for choice",id:child.id,timeoutSeconds:12});
const page = await ox.conversation.search({purpose:"Search child",query:"fixture",conversation:child.id});
const list = await ox.conversation.children({purpose:"List children"});
return {child,state,page,list};` });
    const delegation = toolText((await call("get", { conversationId: id })).data).at(-1) ?? "";
    assert(delegated.text === "(mock) Execution finished." && delegation.startsWith("Script completed") && delegation.includes("needsUser") &&
      delegation.includes("Fixture child") && delegation.includes("Choose for the delegated turn"),
      "The delegated turn did not use the shared start, wait, search and list contracts: " + delegation);
    const children = (await profileRPC.listConversations(12000)).filter(row => row.title === "Fixture child");
    assert(children.length === 1 && !children[0]!.active, "The delegated turn changed selection or failed to appear in Profile history");
    const childID = children[0]!.id;
    const child = (await call("get", { conversationId: childID })).data as { pendingPrompt?: { id: string } };
    assert(child.pendingPrompt, "The child's request did not belong to its own conversation");
    const delegatedChip = `document.querySelector('button[aria-label="1 delegated conversation, 1 need you"]')`;
    await eventually(() => app.evaluate<boolean>(`!!${delegatedChip}`), "Delegated conversations are discoverable in the composer");
    await app.evaluate(`${delegatedChip}.click()`);
    await eventually(() => app.evaluate<boolean>(`document.querySelector('.children-menu')?.innerText.includes('Needs you')`), "Child is marked as needing the user");
    await app.screenshot("delegated-conversations");
    await app.evaluate(`document.querySelector('button.menu-dismiss').click()`);
    await eventually(() => app.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");
    await rejects(call("respond", { conversationId: id, promptId: child.pendingPrompt.id, answer: "Indigo" }), "The parent answered a delegated request");
    await call("respond", { conversationId: childID, promptId: child.pendingPrompt.id, answer: "Indigo" });
    await eventually(async () => toolText((await call("get", { conversationId: childID })).data).some(text => text.includes("Child chose Indigo")),
      "Child prompt response continued its own durable turn");
    const rows = await profileRPC.listConversations(12000);
    assert(rows.some(row => row.id === id && row.active && !!Date.parse(row.createdAt)), "The CLI list omitted the active durable conversation");
    const temp = await call("new", { temporary: true });
    assert(temp.temporary === true && temp.conversationId !== id, "The CLI did not create an isolated temporary conversation");
    const opened = await call("open", { conversationId: id });
    const openedData = opened.data as { id: string; messages: { type?: string }[]; tools: unknown[] };
    assert(openedData.id === id && openedData.messages.some(item => item.type === "assistant") && openedData.tools.length,
      "The reopened CLI conversation omitted messages or tool declarations");
    const promptSource = "execute\nreturn \"Selected \" + await ox.user.choose({purpose:\"Choose a fixture color\",body:\"Choose a fixture color\",options:[\"Indigo\",\"Amber\"]});";
    assert((await call("send", { text: promptSource })).outcome === "needsAttention", "The CLI did not detect a pending choice");
    const waiting = await eventually(async () => {
      const state = (await call("get")).data as { isBusy: boolean; pendingPrompt?: { id: string; options: string[]; requiresApp: boolean } };
      return state.pendingPrompt && { ...state, pendingPrompt: state.pendingPrompt };
    }, "CLI pending prompt metadata");
    const promptId = waiting.pendingPrompt.id;
    assert(waiting.isBusy && !waiting.pendingPrompt.requiresApp && waiting.pendingPrompt.options.includes("Indigo"), "The CLI omitted choice metadata");
    await rejects(call("respond", { conversationId: temp.conversationId, promptId, answer: "Indigo" }), "The CLI answered another conversation’s prompt");
    await call("respond", { conversationId: id, promptId, answer: "Indigo" });
    await rejects(call("respond", { conversationId: id, promptId, answer: "Indigo" }), "The CLI accepted a stale prompt response");
    await eventually(async () => {
      const { data } = await call("get", { conversationId: id });
      return toolText(data).some(text => text.includes("Selected Indigo"));
    }, "CLI prompt answer continued the durable turn");
    const pause = (purpose: string) => call("send", { conversationId: temp.conversationId, wait: false,
      text: `execute\nreturn await ox.user.choose({purpose:${JSON.stringify(purpose)},body:${JSON.stringify(purpose)},options:["Continue","Stop"]});` });
    const pendingPrompt = () => eventually(async () => {
      const current = await call("get", { conversationId: temp.conversationId });
      return (current.data as { pendingPrompt?: { id: string } }).pendingPrompt;
    }, "Queued CLI prompt");
    const paused = await pause("Pause before a follow-up");
    assert(paused.outcome === "queued", "The CLI did not report durable nonblocking admission");
    const pausedPrompt = await pendingPrompt();
    const followUp = await call("send", { conversationId: temp.conversationId, wait: false, text: "reply\nThe queued follow-up ran after the turn." });
    assert(followUp.outcome === "queued", "A follow-up during an active turn was not queued");
    await call("respond", { conversationId: temp.conversationId, promptId: pausedPrompt.id, answer: "Continue" });
    await eventually(async () => assistantText((await call("get", { conversationId: temp.conversationId })).data).includes("The queued follow-up ran after the turn."),
      "Queued follow-up ran after the active turn");
    const queued = await pause("Pause before stopping");
    assert(queued.outcome === "queued", "The CLI did not report durable nonblocking admission");
    await pendingPrompt();
    await call("send", { conversationId: temp.conversationId, wait: false, text: "reply\nThis queued message is cancelled." });
    const stopped = await call("stop", { conversationId: temp.conversationId });
    assert(stopped.wasRunning === true && (await profileRPC.listConversations(12000)).every(row => row.id !== temp.conversationId),
      "The CLI did not stop the temporary conversation or exposed it in durable history");
    await eventually(async () => {
      const { data } = await call("get", { conversationId: temp.conversationId });
      return (data as { isBusy: boolean; pendingPrompt?: unknown }).isBusy === false && !(data as { pendingPrompt?: unknown }).pendingPrompt;
    }, "Stopping the current turn cancelled its pending choice");
    const afterStop = await call("send", { conversationId: temp.conversationId, text: "reply\nThe conversation continued after stopping." });
    assert(afterStop.outcome === "completed" && afterStop.text === "The conversation continued after stopping." &&
      assistantText((await call("get", { conversationId: temp.conversationId })).data).includes("The conversation continued after stopping."),
      "A stopped conversation could not take the next turn");
    assert(!assistantText((await call("get", { conversationId: temp.conversationId })).data).includes("This queued message is cancelled."),
      "Stopping the turn did not cancel the queued message");
    assert(((await call("get")).data as { id: string }).id === id, "A background CLI submission changed the active conversation");
    await app.evaluate(appCall("profileSwitch", { id: separate.profile.id }));
    await app.evaluate(appCall("profileAllowConnections", { allowed: true }));
    assert((await eventually(() => profileRPC.describe(1200), "Connect to the second Profile")).profile?.id === separate.profile.id,
      "The CLI did not connect to the second Profile");
    const other = await call("new");
    assert(other.conversationId !== id, "Two Profiles exposed the same conversation ID");
    await rejects(call("get", { conversationId: id }), "The CLI opened a conversation from the first Profile in the second Profile");
    await rejects(call("get", { conversationId: temp.conversationId }), "The CLI opened a temporary conversation from the first Profile in the second Profile");
    await app.evaluate(appCall("profileAllowConnections", { allowed: false }));
    await app.evaluate(appCall("profileSwitch", { id: currentProfile.profile.id }));
    await eventually(() => profileRPC.describe(1200), "Reconnect to the first Profile");
    const reopened = await call("get", { conversationId: id.toLowerCase() });
    assert((reopened.data as { id: string }).id === id, "A durable CLI conversation ID changed when the Profile reopened");
    if (!await app.evaluate<boolean>(`!!${toggle}`)) {
      await app.evaluate(`document.querySelector('button[aria-label="Settings"]').click()`);
      await clickSheet(currentProfile.profile.name);
    }
    await eventually(() => app.evaluate<boolean>(`${toggle}.checked && !${toggle}.disabled`), "Profile access toggle enabled");
    await app.evaluate(`${toggle}.click()`);
    await eventually(() => app.evaluate<boolean>(`!${toggle}.checked && !${toggle}.disabled`), "Profile access toggle disabled");
    let revoked = false;
    try { await profileRPC.describe(1000); } catch { revoked = true; }
    assert(revoked, "The CLI retained access after the Profile setting was disabled");
    await app.evaluate(`(document.querySelector("dialog[open]")?.dispatchEvent(new Event("cancel",{cancelable:true})) ?? document.querySelector('[data-testid="settings.close"], button.menu-dismiss')?.click());`);
    await eventually(() => app.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");
    await app.evaluate(`document.querySelector('[aria-label="New conversation"]').click()`);
  } finally { profileRPC.close(); }
  const snapshot = await app.evaluate<{ profile: { id: string; folder: string }; selectedModel: { provider: string } }>(appCall("snapshot"));
  const migration = JSON.parse(await readFile(join(data, "profile-migration.json"), "utf8"));
  assert(JSON.stringify(migration.states) === JSON.stringify({ "2026-11-29-authenticate-skill": "current", "2026-10-14-internal-profile-state": "upgradable",
    "2026-10-05-pi-durable": "needsApple", "2026-07-12-ids": "needsApple", "2099-01-01-future": "newer", "windows-preview-1": "unknown" }), "Profile versions were classified wrongly");
  const upgraded = migration.upgraded;
  assert(upgraded.version === "2026-11-29-authenticate-skill" && upgraded.memory === `# Memory

## Response preferences

The user's saved response preferences:

Answer in French.
` &&
    upgraded.archive === `Answer in French.
` && upgraded.soul === null && upgraded.skill?.includes("name: user-farm") && upgraded.notes === "notes" && upgraded.oldSkill === null &&
    JSON.stringify(upgraded.selections) === JSON.stringify({ other: "system", "user-farm": "user" }), "An older Profile was not upgraded like the Apple migrator");
  assert(migration.conflict.includes("already exists") && migration.kept?.includes("Mine."), "A conflicting skill rename did not stop safely");
  assert(migration.unfinished.includes("didn’t finish"), "A Profile left mid-update by the Apple app was not refused");
  const chatRequest = JSON.parse(await readFile(join(data, "chatgpt-request.json"), "utf8"));
  assert(chatRequest.target === "https://api.openai.com/v1/responses" && chatRequest.session && chatRequest.authorized && chatRequest.requests === 2 &&
    chatRequest.body.model === "gpt-6-sol" && chatRequest.body.service_tier === "priority" && chatRequest.body.instructions === "Verify Ox instructions" &&
    chatRequest.body.tools[0]?.name === "ox" && chatRequest.body.tools[0]?.tools[0]?.name === "fixture" &&
    chatRequest.body.stream === true && chatRequest.body.store === false && chatRequest.body.reasoning.effort === "high" &&
    ["max_output_tokens", "temperature", "prompt_cache_retention", "prompt_cache_options"].every(key => !(key in chatRequest.body)),
  "The ChatGPT plan request does not match the Ox Responses endpoint and model options");
  assert(snapshot.selectedModel.provider === "mock", "The Mock provider was not selected");
  await eventually(() => app.evaluate<boolean>(`document.fonts.load('400 15px "Hanken Grotesk"').then(fonts => fonts.length === 1 && fonts[0].status === 'loaded')`), "Bundled typeface");
  await app.evaluate(`document.querySelector('button[aria-label="Choose model"]').click()`);
  await clickSheet("Add more providers");
  await clickSheet("ChatGPT");
  const providerPanel = await app.evaluate<string>(`document.querySelector("dialog[open],.settings-page,.popover").innerText`);
  assert(providerPanel.includes("Continue with ChatGPT") && !providerPanel.includes("API key"), "ChatGPT should offer subscription sign-in only");
  await app.evaluate(`document.querySelector(':is(dialog[open],.settings-page,.popover) .toast button[aria-label="Dismiss"]')?.click()`);
  await app.screenshot("chatgpt-sign-in");
  const refusedKey = await app.evaluate<string>(`${appCall("providerKey", { provider: "chatgpt", key: "offline-test" })}.then(() => "accepted", error => String(error))`);
  assert(refusedKey.includes("Sign in with ChatGPT"), "ChatGPT accepted an API key through IPC");
  const providers = await app.evaluate<{ id: string; auth: string; acceptsKey?: boolean; models: { id: string }[] }[]>(appCall("providers"));
  const openai = providers.find(provider => provider.id === "openai");
  assert(openai?.acceptsKey === true && openai.auth === "key", "The OpenAI API-key provider was not separate from ChatGPT sign-in");
  assert(providers.find(provider => provider.id === "chatgpt")?.models.some(model => model.id === "gpt-6-sol@fast"), "The shared ChatGPT Fast model is missing");
  await clickSheet("Continue with ChatGPT");
  type ChatGPTAuthorization = { authorize: string; host: string; resource: string; scope: string; agent: string; state: string; nonce: string; client: string; prompt: string | null };
  const readAuthorization = async () => JSON.parse(await readFile(join(data, "chatgpt-sign-in.json"), "utf8")) as ChatGPTAuthorization;
  const authorization = await eventually(readAuthorization, "ChatGPT browser authorization");
  const journal = JSON.parse(await readFile(join(data, "desktop.json"), "utf8")) as { deviceID: string };
  assert(authorization.authorize === "https://auth.openai.com/api/accounts/authorize" && authorization.resource === "https://api.openai.com/v1" &&
    authorization.agent === "OpenOx" && authorization.host === "urn:uuid:" + journal.deviceID.toLowerCase() &&
    ["resource.invoke", "chatgpt.tokens.use.direct"].every(scope => authorization.scope.split(" ").includes(scope)), "ChatGPT sign-in did not open the OpenOx subscription flow");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Finish signing in with ChatGPT")`), "ChatGPT browser instructions");
  const invalidCallback = await fetch("http://127.0.0.1:1455/auth/callback?code=offline-test&client_id=offline-client&state=wrong-state");
  assert(invalidCallback.status === 400, "The ChatGPT callback accepted the wrong authorization state");
  await clickSheet("Cancel");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Continue with ChatGPT")`), "Cancel ChatGPT sign-in");
  await clickSheet("Continue with ChatGPT");
  const signed = await eventually(async () => {
    const value = await readAuthorization();
    return value.state !== authorization.state && value;
  }, "Second ChatGPT authorization");
  const issuer = "https://auth.openai.com";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const tokenPart = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const callback = async (session: ChatGPTAuthorization, scope: string) => {
    const jwt = `${tokenPart({ alg: "RS256", kid: "fixture" })}.${tokenPart({ iss: issuer, aud: "offline-client", exp: Date.now() / 1000 + 3600,
      sub: "offline-subject", email: "ox@example.test", nonce: session.nonce })}`;
    await writeFile(join(data, "chatgpt-oauth-fixture.json"), JSON.stringify({
      "/.well-known/openid-configuration": { issuer, jwks_uri: issuer + "/keys", revocation_endpoint: issuer + "/revoke" },
      "/keys": { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", use: "sig", alg: "RS256" }] },
      "/api/accounts/oauth/token": { access_token: "offline-token", refresh_token: "offline-refresh", id_token: jwt + "." + sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString("base64url"),
        token_type: "Bearer", expires_in: 3600, scope },
      "/revoke": {},
    }));
    const success = new URL("http://127.0.0.1:1455/auth/callback");
    success.search = new URLSearchParams({ code: "offline-code", client_id: "offline-client", state: session.state }).toString();
    assert((await fetch(success)).ok, "The ChatGPT callback rejected the valid authorization state");
  };
  await callback(signed, "openid profile");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Allow OpenOx to use your ChatGPT plan, then continue")`),
    "ChatGPT requests consent when the account lacks plan scopes");
  await clickSheet("Continue with ChatGPT");
  const consent = await eventually(async () => {
    const value = await readAuthorization();
    return value.state !== signed.state && value;
  }, "ChatGPT consent retry for the registered account");
  assert(consent.client === "offline-client" && consent.prompt === "consent", "The retry created another registration instead of requesting consent");
  await callback(consent, "resource.invoke chatgpt.tokens.use.direct");
  await eventually(() => app.evaluate<boolean>(`document.querySelector('dialog[open],.settings-page,.popover')?.innerText.includes('ox@example.test')`), "Verified ChatGPT account in provider settings");
  await app.evaluate(`(document.querySelector("dialog[open]")?.dispatchEvent(new Event("cancel",{cancelable:true})) ?? document.querySelector('[data-testid="settings.close"], button.menu-dismiss')?.click())`);
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("dialog[open],.settings-page,.popover")`), "Close ChatGPT provider panel");
  await app.evaluate(`document.querySelector('button[aria-label="New conversation"]').click(); document.querySelector('button[aria-label="Choose model"]').click()`);
  await clickSheet("GPT-6 Sol · Fast");
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("dialog[open],.settings-page,.popover")`), "Selected ChatGPT plan model");
  await enter("Verify the ChatGPT plan connection");
  await eventually(() => app.evaluate<boolean>(`document.querySelector('.transcript')?.innerText.includes("The ChatGPT plan fixture replied from the normal conversation.")`),
    "A normal conversation received a reply from the connected ChatGPT plan fixture");
  await app.screenshot("chatgpt-conversation");
  await app.evaluate(`document.querySelector('button[aria-label="New conversation"]').click(); document.querySelector('button[aria-label="Choose model"]').click()`);
  await clickSheet("Mock");
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("dialog[open],.settings-page,.popover")`), "Restored the Mock model");
  await app.evaluate(`document.querySelector('button[aria-label="Choose model"]').click()`);
  await clickSheet("Provider settings");
  await clickSheet("Sign Out");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open]")?.innerText.includes("Sign out of")`), "Sign-out confirmation");
  await app.evaluate(`[...document.querySelectorAll("dialog[open] button")].filter(button => button.innerText.trim() === "Sign Out").at(-1).click()`);
  await eventually(() => app.evaluate<boolean>(`document.querySelector(".settings-page,.popover,dialog[open]")?.innerText.includes("Continue with ChatGPT")`), "Disconnect ChatGPT account");
  await app.evaluate(`(document.querySelector("dialog[open]")?.dispatchEvent(new Event("cancel",{cancelable:true})) ?? document.querySelector('[data-testid="settings.close"], button.menu-dismiss')?.click()); document.querySelector('[aria-label="Dismiss"]')?.click()`);
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");
  await app.evaluate(appCall("memory", { name: "MEMORY.md", value: "Windows profile verification" }));
  await app.evaluate(appCall("fileWrite", { path: "verification.txt", text: "Local artifact verified" }));
  const read = await app.evaluate<{ text: string }>(appCall("fileRead", { path: "verification.txt" }));
  assert(read.text === "Local artifact verified", "Profile writes could not be read");
  await app.evaluate(appCall("fileWrite", { path: "verification.html", text: `<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Canvas verification</h1><script>Promise.all([ox.service.list({purpose:"List services"}),ox.service.inspect({purpose:"Inspect Calendar",domain:"ios:calendar"})]).then(([items, result]) => { const ok = items.length && result.service.domain === "ios:calendar" && result.actions.addEvent; document.querySelector("h1").textContent = ok ? "Canvas service bridge verified" : "Missing service capability"; parent.postMessage({ check: ok ? "canvas-ok" : "canvas-empty" }, "*"); }).catch(error => parent.postMessage({ check: error.message }, "*"));</script></body></html>` }));
  await app.evaluate(`window.canvasCheck = ""; window.addEventListener("message", event => { if (event.data?.check) window.canvasCheck = event.data.check; })`);
  await app.evaluate(`document.querySelector('[aria-label="Settings"]').click()`);
  await eventually(() => app.evaluate<boolean>(`[...document.querySelectorAll(":is(dialog[open],.settings-page,.popover) button")].some(btn => btn.innerText.trim().split(String.fromCharCode(10))[0] === "Personal")`), "Settings and Profiles");
  await app.evaluate(`[...document.querySelectorAll(":is(dialog[open],.settings-page,.popover) button")].find(btn => btn.innerText.trim().split(String.fromCharCode(10))[0] === "Personal").click()`);
  await eventually(() => app.evaluate<boolean>(`[...document.querySelectorAll(":is(dialog[open],.settings-page,.popover) button")].some(btn => btn.innerText.trim() === "Files")`), "Profile settings");
  await app.evaluate(`[...document.querySelectorAll(":is(dialog[open],.settings-page,.popover) button")].find(btn => btn.innerText.trim() === "Files").click()`);
  await eventually(() => app.evaluate<boolean>(`[...document.querySelectorAll(":is(dialog[open],.settings-page,.popover) button")].some(btn => btn.innerText.includes("verification.html"))`), "Files browser");
  await app.evaluate(`[...document.querySelectorAll(":is(dialog[open],.settings-page,.popover) button")].find(btn => btn.innerText.includes("verification.html")).click()`);
  await eventually(() => app.evaluate<boolean>(`window.canvasCheck === "canvas-ok"`), "Interactive Canvas service bridge");
  await app.screenshot("canvas");
  await app.evaluate(`(document.querySelector("dialog[open]")?.dispatchEvent(new Event("cancel",{cancelable:true})) ?? document.querySelector('[data-testid="settings.close"], button.menu-dismiss')?.click())`);
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("dialog[open],.settings-page,.popover")`), "Close canvas preview");
  const denied = await app.evaluate<boolean>(appCall("fileWrite", { path: ".ox/probe.txt", text: "denied" }) + ".then(()=>false,()=>true)");
  assert(denied, "Private Profile storage was writable");
  const titled = (desktop: typeof app, title: string) => eventually(async () =>
    (await desktop.evaluate<{ conversations: { id: string; title: string }[] }>(appCall("snapshot"))).conversations.find(item => item.title === title), title + " conversation");
  await enter(scenario("Verify Code Mode", 'return await ox.fs.ls({purpose:"List the Profile root",path:"/"});'));
  const codeMode = await titled(app, "Verify Code Mode");
  const listing = await executed(app, codeMode.id, "Shared agent QuickJS execute tool");
  assert(listing.result.split("\n").includes("conversations/"), "The execute tool could not list the Profile root: " + listing.result);
  await eventually(() => app.evaluate<boolean>(`[...document.querySelectorAll('.transcript .step-card')].some(card => card.innerText.includes("List the Profile root")) &&
    document.querySelector('.transcript').innerText.includes('(mock) Execution finished.')`), "Execute step rendered in the transcript");
  await app.evaluate(`document.querySelector('button[aria-label="New conversation"]').click()`);
  await enter(scenario("Verify shared service selection", `const list=await ox.service.list({purpose:"Find the OpenOx service",kind:"web"});
const service=list.find(item=>item.domain==="openox.ai");
if (!service || service.kind!=="web" || list.some(item=>item.kind!=="web")) throw Error("The shared service list is unavailable");
const attached=await ox.service.attach({purpose:"Attach OpenOx",domain:service.domain});
const selected=await ox.service.listAttached({purpose:"List attached services"});
await ox.service.detach({purpose:"Detach OpenOx",domain:service.domain});
await ox.service.detach({purpose:"Check repeated detach",domain:service.domain});
const remaining=await ox.service.listAttached({purpose:"Check selected services"});
if (!attached.attached || selected.length!==1 || selected[0].domain!==service.domain || remaining.length) throw Error("Wrong conversation service selection");
return "SERVICE_SELECTION_VERIFIED";`));
  const selection = await executed(app, (await titled(app, "Verify shared service selection")).id, "Shared local service list, attachment, and idempotent detach");
  assert(selection.result === "SERVICE_SELECTION_VERIFIED" && !selection.conversation.services.length, "Service selection failed: " + selection.result);
  await eventually(() => app.evaluate<boolean>(`[...document.querySelectorAll('.sidebar-row > .nav')].some(button => button.innerText.includes('Verify Code Mode'))`), "Original Code Mode conversation in the sidebar");
  await app.evaluate(`[...document.querySelectorAll('.sidebar-row > .nav')].find(button => button.innerText.includes('Verify Code Mode')).click()`);
  await eventually(() => app.evaluate<boolean>(`document.querySelector('.transcript')?.innerText.includes('Verify Code Mode') &&
    !document.querySelector('.transcript').innerText.includes('Verify shared service selection')`), "Restore the existing Code Mode conversation");
  await enter("reply\n" + readyReply);
  await eventually(() => app.evaluate<boolean>(`!document.querySelector('[aria-label=Stop]') && [...document.querySelectorAll('.transcript .msg-chief')].some(reply =>
    reply.querySelector('h2')?.textContent === 'Windows is ready' && reply.querySelector('strong')?.textContent === 'formatted response' && reply.querySelector('pre')?.innerText.includes('OpenOx Windows'))`),
    "Streaming Markdown response");
  await app.screenshot("conversation-light");
  const verificationManifest = {
    domain: "windows-verification.example", kind: "api", auth: { type: "none" }, baseUrl: "https://windows-verification.example/api/",
    name: "Windows Verification", faviconUrl: "https://openox.ai/assets/services/openox.ai/favicon.png",
    description: "A smoke fixture that verifies reusable local services without a network request.",
    actions: [{ id: "verify", label: "Verify", description: "Return an offline verification result.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false }, outputSchema: { type: "boolean" }, requireApproval: false, requireAuth: false, defaultArgs: {} }],
  };
  await enter(scenario("Verify service authoring", `const root="/repositories/local/api/windows-verification.example";
await ox.fs.mkdir({purpose:"Make the service folder",path:root,recursive:true});
await ox.fs.write({purpose:"Save the service manifest",path:root+"/service.json",content:${JSON.stringify(JSON.stringify(verificationManifest, null, 2))}});
await ox.fs.write({purpose:"Save the service handlers",path:root+"/actions.js",content:'window.ox.install(({action}) => action("verify", {invoke: () => true}));'});
let repository={version:3,name:"Local",services:[],skills:[]};
try { repository=JSON.parse(await ox.fs.read({purpose:"Read the Local repository",path:"/repositories/local/repository.json"})); } catch {}
repository.services=[...new Set([...repository.services,"api:windows-verification.example"])];
await ox.fs.write({purpose:"Register the service",path:"/repositories/local/repository.json",content:JSON.stringify(repository,null,2)});
return await ox.service.validate({purpose:"Validate the service",domain:"windows-verification.example"});`));
  const authoredResult = await executed(app, codeMode.id, "Local service authoring through the virtual filesystem");
  assert(authoredResult.json<{ valid: boolean }>().valid === true, "The authored service did not validate: " + authoredResult.result);
  const services = await app.evaluate<{ id: string }[]>(appCall("services"));
  assert(services.some(value => value.id === "api:windows-verification.example"), "The generated service was not registered");
  const selected = (await app.evaluate<{ conversations: { id: string; title: string }[] }>(appCall("snapshot"))).conversations.find(item => item.title === "Verify Code Mode");
  assert(selected, "No conversation for the service approval");
  await app.evaluate(`window.actionVerification = null; void ${appCall("serviceInvoke", { id: "api:windows-verification.example", action: "verify", args: {}, conversation: selected.id })}.then(value => { window.actionVerification = value; }, error => { window.actionVerification = String(error); });`);
  await eventually(() => app.evaluate<boolean>(`[...document.querySelectorAll(".decision button")].some(btn => btn.innerText === "Allow")`), "Generated service invocation approval");
  await app.evaluate(`[...document.querySelectorAll(".decision button")].find(btn => btn.innerText === "Allow").click()`);
  await eventually(() => app.evaluate<boolean>(`window.actionVerification === true`), "Generated action sandbox result");
  const verificationService = "api:windows-verification.example";
  await app.evaluate(appCall("actionPolicy", { value: "block" }));
  const blocked = await app.evaluate<string>(`${appCall("serviceInvoke", { id: verificationService, action: "verify", args: {}, conversation: selected.id })}.then(() => "allowed", error => String(error))`);
  assert(blocked.includes("blocked by your action permissions"), "The global action policy did not block a service action");
  await app.evaluate(appCall("actionPolicy", { service: verificationService, value: "ask" }));
  await app.evaluate(appCall("actionPolicy", { service: verificationService, action: "verify", value: "allow" }));
  assert(await app.evaluate<boolean>(appCall("serviceInvoke", { id: verificationService, action: "verify", args: {}, conversation: selected.id })), "Explicit permission did not override inherited policies");
  await app.evaluate(appCall("actionPolicy", { value: "inherit" }));
  await app.evaluate(appCall("actionPolicy", { service: verificationService, value: "inherit" }));
  await app.evaluate(appCall("actionPolicy", { service: verificationService, action: "verify", value: "inherit" }));
  const local = join(snapshot.profile.folder, "repositories", "Local");
  const authored = await readFile(join(local, "api", "windows-verification.example", "service.json"), "utf8");
  const packageID = "windows-package.example";
  async function createServicePackage(name: string) {
    const manifest = { ...JSON.parse(authored), domain: packageID, baseUrl: "https://" + packageID + "/", name };
    const prefix = "services/api/" + packageID + "/";
    const zip = new yazl.ZipFile();
    const output = pipeline(zip.outputStream, createWriteStream(join(data, "service-preview.service")));
    zip.addBuffer(Buffer.from(JSON.stringify({ version: 1, kind: "api", domain: packageID })), "package.json", { compress: false });
    zip.addBuffer(Buffer.from(JSON.stringify(manifest)), prefix + "service.json", { compress: false });
    zip.addBuffer(Buffer.from('window.ox.install(({action}) => action("verify", {invoke: () => true}));'), prefix + "actions.js", { compress: false });
    zip.addBuffer(Buffer.from(name), prefix + "assets/fixture.txt", { compress: false });
    zip.end();
    await output;
  }
  await createServicePackage("Imported Service");
  await app.evaluate(`document.querySelector('[aria-label="Settings"]').click()`);
  await clickSheet("Services");
  await clickSheet("Import Service");
  await clickSheet("Open .service Package");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Imported Service")`), "Service package preview");
  await app.evaluate(`document.querySelector('.toast [aria-label="Dismiss"]')?.click()`);
  await app.screenshot("service-import");
  await clickSheet("Add Service");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Attach to Conversation")`), "Imported service detail");
  await createServicePackage("Replacement Service");
  await app.evaluate(`document.querySelector(':is(dialog[open],.settings-page,.popover) button[aria-label="Back"]').click()`);
  await clickSheet("Open .service Package");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Replacement Service")`), "Service replacement preview");
  await clickSheet("Replace Service");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Attach to Conversation")`), "Replaced service detail");
  assert(await readFile(join(local, "api", packageID, "assets", "fixture.txt"), "utf8") === "Replacement Service", "Service replacement did not preserve the package’s nested sources");
  await clickSheet("Export Service Package");
  const exported = await eventually(() => readFile(join(data, "service-export.service")), "Service package export");
  await writeFile(join(data, "service-preview.service"), exported);
  await app.evaluate(`document.querySelector(':is(dialog[open],.settings-page,.popover) button[aria-label="Back"]').click()`);
  await clickSheet("Open .service Package");
  await eventually(() => app.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Replacement Service")`), "Exported service round trip");
  await clickSheet("Cancel");
  await app.evaluate(`(document.querySelector("dialog[open]")?.dispatchEvent(new Event("cancel",{cancelable:true})) ?? document.querySelector('[data-testid="settings.close"], button.menu-dismiss')?.click())`);
  await eventually(() => app.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");

  const { items: scheduled } = await app.evaluate<{ items: { id: string; status: string }[] }>(appCall("scheduleSave", { schedule: { id: "", name: "Schedule workflow", prompt: "reply\n" + readyReply, next: Date.now() + 60_000, interval: 0, enabled: true } }));
  assert(scheduled.length === 1, "The new schedule did not save");
  const scheduleID = scheduled[0]!.id;
  const scheduledChat = await app.evaluate<{ title: string }>(appCall("scheduleRun", { id: scheduleID }));
  assert(scheduledChat.title === "Schedule workflow", "Run Now did not create its scheduled conversation");
  await eventually(async () => (await app.evaluate<{ items: { id: string; status: string }[] }>(appCall("schedules"))).items.find(item => item.id === scheduleID)?.status === "completed", "Shared one-time schedule settlement");
  const { items } = await app.evaluate<{ items: { id: string; name: string }[] }>(appCall("scheduleSave", { schedule: { id: "", name: "Schedule approval",
    prompt: scenario("Verify a scheduled approval", 'await ox.fs.write({purpose:"Save a scheduled draft",path:"scheduled-draft.txt",content:"Draft"});\ntry { await ox.fs.rm({purpose:"Remove the scheduled draft",path:"scheduled-draft.txt"}); return "removed"; } catch { return "SCHEDULED_REMOVAL_DENIED"; }'), next: Date.now() + 60_000, interval: 0, enabled: true } }));
  const approvalSchedule = items.find(item => item.name === "Schedule approval")!;
  const approvalChat = await app.evaluate<{ id: string }>(appCall("scheduleRun", { id: approvalSchedule.id }));
  await eventually(async () => (await app.evaluate<{ items: { id: string; status: string; enabled: boolean }[] }>(appCall("schedules"))).items
    .some(item => item.id === approvalSchedule.id && !item.enabled && item.status.includes("needs attention")), "Schedule pauses on an approval request");
  const request = (await app.evaluate<{ id: string; status?: string }[]>(appCall("requests", { id: approvalChat.id }))).find(item => !item.status);
  assert(request, "The scheduled conversation should retain its pending approval");
  await app.evaluate(appCall("respond", { id: request.id, answer: "Deny" }));
  assert((await executed(app, approvalChat.id, "Scheduled approval finishes separately")).result === "SCHEDULED_REMOVAL_DENIED", "The scheduled run ignored the denied approval");

  const conditionalSchedule = { purpose: "Schedule a condition check", name: "Weekly condition check",
    prompt: scenario("Verify scheduled condition", 'return await ox.schedule.complete({purpose:"Condition met"});'),
    frequency: "weekly", weekday: "monday", hour: 9, minute: 15, timeZone: "America/New_York", condition: "The fixture is ready",
    deadline: new Date(Date.now() + 9 * 86400_000).toISOString(), conversation: "current" };
  const linkedChat = await app.evaluate<{ id: string }>(appCall("send", { text: scenario("Verify schedule authoring", `return await ox.schedule.create(${JSON.stringify(conditionalSchedule).replaceAll("</", "<\\/")});`),
    temporary: false, attachments: [], services: [] }));
  const scheduleRequest = await eventually(async () => (await app.evaluate<{ id: string; status?: string }[]>(appCall("requests", { id: linkedChat.id })))
    .find(item => !item.status), "Schedule authoring approval");
  await app.evaluate(appCall("respond", { id: scheduleRequest.id, answer: "Allow" }));
  const scheduledItems = () => app.evaluate<{ items: { id: string; name: string; status: string; recurrence: { type: string; timeZone: string }; next: number }[] }>(appCall("schedules"));
  const weekly = await eventually(async () => (await scheduledItems()).items.find(item => item.name === "Weekly condition check"), "Code Mode schedule creation");
  const localTime = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: weekly.recurrence.timeZone, weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(weekly.next).map(part => [part.type, part.value]));
  assert(weekly.recurrence.type === "weekly" && weekly.recurrence.timeZone === "America/New_York" &&
    localTime.weekday === "Monday" && localTime.hour === "09" && localTime.minute === "15",
    "The weekly schedule did not retain its local weekday and time");
  assert((await executed(app, linkedChat.id, "Schedule authoring finishes")).result.includes("Weekly condition check"), "Schedule creation returned the wrong schedule");
  const linkedRun = await app.evaluate<{ id: string }>(appCall("scheduleRun", { id: weekly.id }));
  assert(linkedRun.id === linkedChat.id, "Run Now did not continue the selected conversation");
  await eventually(async () => (await scheduledItems()).items.find(item => item.id === weekly.id)?.status === "completed", "Conditional schedule completion from Code Mode");
  await executed(app, linkedChat.id, "Conditional check finishes");

  await app.evaluate(appCall("preferences", { appearance: "dark" }) + '.then(value => { window.dispatchEvent(new Event("theme")); return value; })');
  await app.send("Page.reload");
  await eventually(() => app.evaluate<boolean>("document.documentElement.dataset.theme === 'dark' && !!document.querySelector('textarea[aria-label=Message]')"), "Dark mode");
  await eventually(() => app.evaluate<boolean>(`[...document.querySelectorAll('.sidebar-row > .nav')].some(button => button.innerText.includes('Schedule workflow'))`), "Scheduled conversation restored in sidebar");
  await app.evaluate(`[...document.querySelectorAll('.sidebar-row > .nav')].find(button => button.innerText.includes('Schedule workflow')).click()`);
  await eventually(() => app.evaluate<boolean>("document.body.innerText.includes('Windows is ready')"), "Chat history after renderer reload");
  await app.screenshot("conversation-dark");
  await app.setViewport(420, 760);
  await wait(350);
  await app.evaluate("document.querySelector('[aria-label=\"Close sidebar\"]')?.click()");
  await eventually(() => app.evaluate<boolean>(`(() => {
    const pane = document.querySelector(".chat");
    const slots = [...pane.querySelectorAll(".chat-head > .icon-btn")];
    return Math.abs(pane.getBoundingClientRect().left) < 1 && slots.every(btn => btn.getBoundingClientRect().right <= innerWidth);
  })()`), "Compact layout transition");
  await app.screenshot("conversation-compact");
  const before = await app.evaluate<{ conversations: unknown[] }>(appCall("snapshot"));
  await app.evaluate(appCall("send", { text: "Temporary Windows check", temporary: true, attachments: [], services: [] }));
  const after = await app.evaluate<{ conversations: unknown[] }>(appCall("snapshot"));
  assert(before.conversations.length === after.conversations.length, "Temporary conversation appeared in saved history");
  const legacyService = join(snapshot.profile.folder, ".ox", "windows-services", "web", "legacy-service.example");
  await mkdir(legacyService, { recursive: true });
  await writeFile(join(legacyService, "service.json"), JSON.stringify({ ...JSON.parse(authored), domain: "legacy-service.example", baseUrl: "https://legacy-service.example/", name: "Existing Windows service" }));
  await writeFile(join(legacyService, "actions.js"), 'window.ox.install(({action}) => action("verify", {invoke: () => true}));');

  const mcpOrigin = "https://windows-mcp-oauth.example";
  const webOrigin = "https://windows-web.example";
  const browserOrigin = "https://windows-browser.example";
  let fixtureOrigin = "";
  let pkce = "";
  let registrationCount = 0;
  const accountLoads: string[] = [];
  let popupLoads = 0;
  let tokenCount = 0;
  let requiredAccess = "mcp-fixture-access";
  const protectedCode = "246810";
  const protectedToken = 'fixture-secret-"quoted"';
  let protectedRequests = 0;
  const configuredKey = "static-api-key-fixture-value";
  let configuredRequests = 0;
  const apiOAuthDomain = "windows-api-oauth.example";
  const apiOAuthService = "api:" + apiOAuthDomain;
  const apiOAuthClient = "openox-windows-fixture";
  const apiOAuthCallback = "com.openox.fixture://oauth/callback";
  const apiOAuthInitial = "fixture-api-oauth-initial";
  const apiOAuthRenewed = "fixture-api-oauth-renewed";
  const apiOAuthRefresh = "fixture-api-oauth-refresh";
  let apiOAuthExchanges = 0;
  let apiOAuthRequests = 0;
  let apiOAuthRevoked = false;
  let apiOAuthChallenge = "";
  const gitOrigin = "https://windows-git.example/git-fixture.git";
  const conflictDomain = "windows-repo-conflict.example";
  const conflictID = "api:" + conflictDomain;
  const conflictManifest = { ...JSON.parse(authored), domain: conflictDomain, baseUrl: `https://${conflictDomain}/`, name: "Repository conflict fixture" };
  const gitToken = "fixture-private-git-access";
  const gitHeader = "Basic " + Buffer.from("x-access-token:" + gitToken).toString("base64");
  const gitRoot = join(data, "git-fixtures");
  const gitSource = join(gitRoot, "source");
  await mkdir(gitRoot, { recursive: true });
  const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", windowsHide: true }).trim();
  git(["init", "-q", "-b", "main", gitSource]);
  git(["-C", gitSource, "config", "user.email", "fixture@example.invalid"]);
  git(["-C", gitSource, "config", "user.name", "Ox Fixture"]);
  await writeFile(join(gitSource, "ox.json"), JSON.stringify({ version: 2, name: "Private Git fixture", services: [conflictID] }));
  const gitService = join(gitSource, "api", conflictDomain);
  await mkdir(gitService, { recursive: true });
  await writeFile(join(gitService, "service.json"), JSON.stringify(conflictManifest));
  await writeFile(join(gitService, "actions.js"), 'window.ox.install(({action}) => action("verify", {invoke: () => false}));');
  await writeFile(join(gitSource, "snapshot.txt"), "Pinned fixture snapshot");
  git(["-C", gitSource, "add", "."]);
  git(["-C", gitSource, "commit", "-qm", "Pinned fixture"]);
  const fixturePin = git(["-C", gitSource, "rev-parse", "HEAD"]);
  await writeFile(join(gitSource, "snapshot.txt"), "Latest fixture snapshot");
  git(["-C", gitSource, "commit", "-qam", "Unpinned fixture"]);
  git(["clone", "-q", "--bare", gitSource, join(gitRoot, "git-fixture.git")]);
  let gitAuthorized = 0;
  mcpFixture = createServer(async (request, response) => {
    try {
      const address = new URL(request.url!, mcpOrigin);
      const reply = (value: unknown, status = 200, headers: Record<string, string> = {}) => {
        response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(value));
      };
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      if (address.pathname.startsWith("/git-fixture.git/")) {
        if (request.headers.authorization !== gitHeader) {
          response.writeHead(404).end();
          return;
        }
        gitAuthorized++;
        const process = spawn("git", ["http-backend"], { windowsHide: true, env: { ...globalThis.process.env,
          GIT_PROJECT_ROOT: gitRoot, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: address.pathname,
          QUERY_STRING: address.search.slice(1), REQUEST_METHOD: request.method, CONTENT_LENGTH: String(chunks.reduce((size, chunk) => size + chunk.length, 0)),
          CONTENT_TYPE: String(request.headers["content-type"] ?? ""), REMOTE_USER: "fixture",
        }, stdio: ["pipe", "pipe", "ignore"] });
        process.stdin.end(Buffer.concat(chunks));
        const parts: Buffer[] = [];
        for await (const data of process.stdout) parts.push(data);
        const payload = Buffer.concat(parts);
        const split = payload.indexOf("\r\n\r\n");
        assert(split > 0, "Git smart HTTP fixture returned no headers");
        const headers: Record<string, string> = {};
        let status = 200;
        for (const line of payload.subarray(0, split).toString().split("\r\n")) {
          const delimiter = line.indexOf(":");
          const name = line.slice(0, delimiter);
          const value = line.slice(delimiter + 1).trim();
          if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
          else headers[name] = value;
        }
        response.writeHead(status, headers).end(payload.subarray(split + 4));
      } else if (address.pathname === "/secure/check") {
        const data = JSON.parse(body);
        assert(request.method === "POST" && request.headers.authorization === protectedToken &&
          data.code === protectedCode && data.label === "Project Alder", "The authorized API did not receive the requested fields");
        protectedRequests++;
        reply({ code: Number(data.code), saved: request.headers.authorization, encoded: Buffer.from(protectedToken).toString("base64url") });
      } else if (address.pathname === "/secure/credential") {
        assert(request.headers["x-fixture-key"] === configuredKey, "The API credential was not applied to the declared endpoint");
        configuredRequests++;
        reply(true);
      } else if (address.pathname === "/api-oauth/authorize") {
        const query = address.searchParams;
        apiOAuthChallenge = query.get("code_challenge") ?? "";
        assert(query.get("client_id") === apiOAuthClient && query.get("redirect_uri") === apiOAuthCallback &&
          query.get("response_type") === "code" && query.get("scope") === "read" && query.get("code_challenge_method") === "S256" &&
          apiOAuthChallenge.length === 43, "Authorization did not use the installed OAuth declaration");
        const state = query.get("state");
        assert(state && state.length === 43, "Authorization state missing");
        response.writeHead(200, { "Content-Type": "text/html" }).end('<h1>Connect the fixture account</h1>' +
          '<a id="wrong" href="' + apiOAuthCallback + '?code=wrong&amp;state=unexpected">Wrong callback</a> ' +
          '<a id="frame" target="subframe" href="/api-oauth/return?state=' + state + '">Subframe callback</a> ' +
          '<a id="approve" href="/api-oauth/return?state=' + state + '">Authorize</a><iframe name="subframe"></iframe>');
      } else if (address.pathname === "/api-oauth/return") {
        response.writeHead(302, { Location: apiOAuthCallback + "?code=fixture-authorization-code&state=" + address.searchParams.get("state") }).end();
      } else if (address.pathname === "/api-oauth/token") {
        const form = new URLSearchParams(body);
        assert(request.method === "POST" && form.get("client_id") === apiOAuthClient, "Token exchange did not use the declared OAuth client");
        if (form.get("grant_type") === "authorization_code") {
          assert(form.get("code") === "fixture-authorization-code" && form.get("redirect_uri") === apiOAuthCallback &&
            createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === apiOAuthChallenge, "Token exchange failed PKCE");
          apiOAuthExchanges++;
          reply({ access_token: apiOAuthInitial, refresh_token: apiOAuthRefresh, token_type: "Bearer", scope: "read", expires_in: 45 });
        } else {
          assert(form.get("grant_type") === "refresh_token" && form.get("refresh_token") === apiOAuthRefresh, "OAuth did not refresh the saved account");
          apiOAuthExchanges++;
          await wait(300);
          reply({ access_token: apiOAuthRenewed, token_type: "Bearer", expires_in: 3600 });
        }
      } else if (address.pathname === "/api-oauth/verify") {
        apiOAuthRequests++;
        assert(request.headers.authorization === "Bearer " + apiOAuthRenewed, "The API did not receive the refreshed account credential");
        reply({ status: true, echo: apiOAuthRenewed }, apiOAuthRevoked ? 401 : 200);
      } else if (address.pathname === "/web/redirect") response.writeHead(302, { Location: "/web/article" }).end();
      else if (address.pathname === "/web/multiple-choices") response.writeHead(300, { Location: "/web/article", "Content-Type": "text/plain" }).end("Multiple representations");
      else if (address.pathname === "/web/no-location") response.writeHead(307).end();
      else if (address.pathname === "/web/blocked") response.writeHead(302, { Location: "http://127.0.0.1:1/private" }).end();
      else if (address.pathname === "/web/article") {
        const text = "This fixture article verifies that OpenOx extracts readable Markdown from public web pages while retaining the title and the linked sections.";
        response.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "fixture=do-not-expose" })
          .end(`<html><head><title>Fixture HTML article</title></head><body><article><h1>Fixture HTML article</h1><p>${text.repeat(6)}</p></article></body></html>`);
      } else if (address.pathname === "/web/text") response.writeHead(200, { "Content-Type": "text/plain" }).end("ab€c");
      else if (address.pathname === "/web/account") {
        const account = address.searchParams.get("name") === "b" ? "b" : "a";
        accountLoads.push(account);
        response.writeHead(200, { "Content-Type": "text/html" }).end(`<html data-account="${account}"><head><title>Fixture account ${account}</title></head>
          <body><h1>Account ${account}</h1><label>Private field <input value="private field contents"></label>
          <button onclick="document.documentElement.dataset.signedIn='true';document.querySelector('h1').textContent='Signed in to ${account}'">Sign in</button>
          <iframe src="/web/account-frame"></iframe></body></html>`);
      } else if (address.pathname === "/web/account-frame") {
        response.writeHead(200, { "Content-Type": "text/html" }).end("<h2>Account iframe</h2>");
      } else if (address.pathname === "/web/events") {
        response.writeHead(200, { "Content-Type": "text/html" }).end(`<button>Send fixture request</button><script>
          console.warn("first-load fixture");
          document.querySelector("button").onclick = () => setTimeout(() => fetch("/web/event-body?token=fixture-url-secret",
            { method: "POST", headers: { Authorization: "Bearer fixture-header-secret" }, body: JSON.stringify({ password: "fixture-request-secret", count: 3 }) }), 250);
        </script>`);
      } else if (address.pathname === "/web/event-body") {
        reply({ sessionToken: "fixture-response-secret", received: JSON.parse(body).count });
      } else if (address.pathname === "/web/export") {
        response.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><style>
          body{margin:0;font:16px sans-serif} main{height:2150px;display:flex;flex-direction:column;justify-content:space-between}
          footer{height:280px;background:#125ede;color:white}
          </style><main><h1>Browser export top sentinel</h1><footer>Browser export bottom sentinel</footer></main>`);
      } else if (address.pathname === "/web/account-popup") {
        await wait(500);
        popupLoads++;
        response.writeHead(200, { "Content-Type": "text/html" }).end("<title>Fixture provider sign-in</title><h1>Provider sign-in</h1>");
      }
      else if (address.pathname === "/search") {
        if (address.searchParams.get("q") !== "library + tools" || address.searchParams.get("fixed") !== "a+b" || address.searchParams.has("after")) {
          response.writeHead(400).end("Unexpected search URL");
        } else response.writeHead(200, { "Content-Type": "text/html" }).end("<main>Search fixture window</main>");
      }
      else if (address.pathname === "/web/feed") {
        const feed = '<?xml version="1.0" encoding="UTF-16"?><?xml-stylesheet type="text/xsl" href="/not-fetched.xsl"?>' +
          '<!DOCTYPE rss><rss version="2.0"><channel><title>Fixture RSS</title><item><title>New entry</title><link>/web/article</link><description>Abstract</description></item></channel></rss>';
        response.writeHead(200, { "Content-Type": "application/octet-stream" }).end(Buffer.from("\uFEFF" + feed, "utf16le"));
      }
      else if (address.pathname === "/web/document") response.writeHead(200, { "Content-Type": "application/pdf" }).end(pdfFixture());
      else if (address.pathname === "/web/japanese-document") response.writeHead(200, { "Content-Type": "application/pdf" }).end(pdfFixture(true));
      else if (address.pathname === "/.well-known/oauth-protected-resource/mcp") {
        reply({ resource: mcpOrigin + "/mcp", authorization_servers: [mcpOrigin], scopes_supported: ["read"] });
      } else if (address.pathname === "/.well-known/oauth-authorization-server") {
        reply({ issuer: mcpOrigin, authorization_endpoint: mcpOrigin + "/authorize", registration_endpoint: mcpOrigin + "/register",
          token_endpoint: mcpOrigin + "/token", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
      } else if (address.pathname === "/register") {
        const registration = JSON.parse(body);
        assert(registration.client_name === "OpenOx" && registration.redirect_uris.length === 1, "MCP did not register OpenOx");
        registrationCount++;
        reply({ ...registration, client_id: "ox-mcp-fixture" }, 201);
      } else if (address.pathname === "/authorize") {
        const query = address.searchParams;
        assert(query.get("client_id") === "ox-mcp-fixture" && query.get("resource") === mcpOrigin + "/mcp" && query.get("code_challenge_method") === "S256", "Incorrect MCP authorization request");
        pkce = query.get("code_challenge")!;
        const redirect = new URL(query.get("redirect_uri")!);
        redirect.searchParams.set("code", "mcp-fixture-code");
        redirect.searchParams.set("state", query.get("state")!);
        response.writeHead(302, { Location: redirect.href }).end();
      } else if (address.pathname === "/token") {
        const token = new URLSearchParams(body);
        if (token.get("grant_type") === "refresh_token") assert(token.get("refresh_token") === "mcp-fixture-refresh", "Incorrect MCP refresh credential");
        else assert(token.get("code") === "mcp-fixture-code" && createHash("sha256").update(token.get("code_verifier")!).digest("base64url") === pkce,
          "Incorrect MCP OAuth code exchange");
        tokenCount++;
        reply({ access_token: requiredAccess, token_type: "Bearer", refresh_token: "mcp-fixture-refresh" });
      } else if (address.pathname !== "/mcp" || request.method !== "POST") response.writeHead(405).end();
      else if (request.headers.authorization !== "Bearer " + requiredAccess) {
        response.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource/mcp", scope="read"` }).end();
      } else {
        const rpc = JSON.parse(body);
        if (rpc.id === undefined) { response.writeHead(202).end(); return; }
        const result = rpc.method === "initialize" ? { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "MCP verification", version: "1" } }
          : rpc.method === "resources/list" ? { resources: [{ uri: "notes://team/plan.md", name: "Plan", mimeType: "text/markdown" }] }
          : rpc.method === "resources/read" ? { contents: [{ uri: rpc.params.uri, mimeType: "text/markdown", text: "MCP file verified" }] }
          : rpc.method === "tools/call" ? { content: [{ type: "text", text: "MCP verified" }] } : { tools: [{ name: "verify", inputSchema: { type: "object" } }] };
        reply({ id: rpc.id, jsonrpc: "2.0", result });
      }
    } catch (error) { response.writeHead(500).end(String(error)); }
  });
  mcpFixture.listen(0, "127.0.0.1");
  await once(mcpFixture, "listening");
  const address = mcpFixture.address();
  assert(address && typeof address !== "string", "MCP fixture did not start");
  fixtureOrigin = "http://127.0.0.1:" + address.port;
  await writeFile(join(data, "web-fixture.json"), JSON.stringify(fixtureOrigin));
  await app.setViewport(1120, 790);
  await app.evaluate(`document.querySelector('[aria-label="Add attachment"]').click()`);
  await eventually(() => app.evaluate<boolean>(`!!document.querySelector('[role=menu] [role=menuitem]')`), "Attachment menu");
  await app.evaluate(`[...document.querySelectorAll('[role=menu] [role=menuitem]')].find(item => item.innerText === 'Services').click()`);
  await eventually(() => app.evaluate<boolean>(`!!document.querySelector('[data-testid="conversation.attach.explore"]')`), "Service picker");
  await app.evaluate(`document.querySelector('[data-testid="conversation.attach.explore"]').click()`);
  await clickSheet("Connect Remote MCP");
  await app.evaluate(`document.querySelector('input[name=endpoint]').value = ${JSON.stringify(mcpOrigin + "/mcp")}; document.querySelector('input[name=name]').value = 'MCP OAuth verification'`);
  await clickSheet("Connect");
  await eventually(() => app.evaluate<boolean>(`document.querySelector('dialog[open],.settings-page,.popover')?.innerText.includes('Detach from Conversation')`), "Remote MCP added and attached in the service explorer");
  const accessToken = `[...document.querySelectorAll(':is(dialog[open],.settings-page,.popover) summary')].find(summary => summary.innerText === 'Access token')`;
  await app.evaluate(`(${accessToken}).click()`);
  await eventually(() => app.evaluate<boolean>(`document.querySelector(':is(dialog[open],.settings-page,.popover) details[open] input[type="password"]') !== null`), "Optional MCP access token form");
  assert(!await app.evaluate<boolean>(`document.querySelector('dialog[open],.settings-page,.popover')?.innerText.includes('Choose an API service.')`), "The MCP token panel tried to use API-only authorization");
  await app.evaluate(`(${accessToken}).click()`);
  await app.screenshot("mcp-service");
  const added = (await app.evaluate<{ id: string; name: string }[]>(appCall("services"))).find(item => item.name === "MCP OAuth verification");
  assert(added, "The connected MCP service was missing from the Profile");
  const mcpID = added.id;
  const renamedMCP = "Renamed MCP verification";
  const mcpSource = join(snapshot.profile.folder, "repositories", "Local", "mcp", mcpID.slice("mcp:".length), "service.json");
  const originalMCP = await readFile(mcpSource, "utf8");
  await clickSheet("Rename Service");
  await eventually(() => app.evaluate<boolean>(`!!document.querySelector(':is(dialog[open],.settings-page,.popover) input')`), "Service name form");
  await app.evaluate(`(() => {
    const input = document.querySelector(':is(dialog[open],.settings-page,.popover) input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(renamedMCP)});
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  })()`);
  await clickSheet("Save");
  await eventually(() => app.evaluate<boolean>(`document.querySelector(':is(dialog[open],.settings-page,.popover) h3')?.textContent === ${JSON.stringify(renamedMCP)} &&
    [...document.querySelectorAll('.float-chips > *')].some(chip => chip.innerText.includes(${JSON.stringify(renamedMCP)}))`), "Service rename updates the detail and attached chip");
  assert(await readFile(mcpSource, "utf8") === originalMCP, "Renaming the MCP service rewrote its source");
  await app.screenshot("service-display-name");
  await app.close();
  const standardActions = JSON.parse(await readFile(join(import.meta.dirname, "../../../packages/agent/src/functions/service/standard-actions.json"), "utf8")) as {
    web: { id: string; outputSchema: { properties: { items: { items: { properties: Record<string, unknown> } } } } }[];
  };
  const standardSearch = standardActions.web.find(action => action.id === "search");
  assert(standardSearch, "The shared search contract is missing");
  standardSearch.outputSchema.properties.items.items.properties.data = {
    type: "object", properties: { source: { type: "string" } }, required: ["source"], additionalProperties: false,
  };
  const searchDomains = ["windows-search-a.example", "windows-search-b.example"];
  const localPath = join(local, "repository.json");
  const repository = JSON.parse(await readFile(localPath, "utf8"));
  const localConflict = join(local, "api", conflictDomain);
  await mkdir(localConflict, { recursive: true });
  await writeFile(join(localConflict, "service.json"), JSON.stringify(conflictManifest));
  await writeFile(join(localConflict, "actions.js"), 'window.ox.install(({action}) => action("verify", {invoke: () => true}));');
  for (const domain of searchDomains) {
    const folder = join(local, "web", domain);
    await mkdir(folder, { recursive: true });
    const search = { ...standardSearch, label: "Search", baseUrl: `https://${domain}/search?q={query}&fixed=a%2Bb&after={cursor}` };
    await writeFile(join(folder, "service.json"), JSON.stringify({ domain, name: domain, description: "Smoke search fixture", baseUrl: `https://${domain}/`, actions: [search] }));
    await writeFile(join(folder, "actions.js"), `window.ox.install(({action}) => action("search", {invoke: args => ({
      items: [{title:args.query,url:${JSON.stringify("https://example.com/item?utm_source=" + domain)},snippet:document.querySelector("main").textContent,data:{source:"fixture"}}],
      nextCursor:"next",scope:"Fixture pages",coverage:"partial"})}));`);
  }
  const accountDomain = "windows-session.example";
  const accountFolder = join(local, "web", accountDomain);
  const sessionsAction = standardActions.web.find(action => action.id === "listSessions");
  assert(sessionsAction, "The shared session discovery contract is missing");
  const emptySchema = { type: "object", properties: {}, additionalProperties: false };
  const accountActions = [{ ...sessionsAction, label: "List Sessions" },
    { id: "login", label: "Sign in", inputSchema: emptySchema, outputSchema: { type: "null" }, requireApproval: false, requireAuth: false },
    { id: "visit", label: "Visit account", inputSchema: emptySchema, outputSchema: { type: "object", additionalProperties: false,
      required: ["account", "visits", "logins"], properties: { account: { type: "string" }, visits: { type: "integer" }, logins: { type: "integer" } } },
      requireApproval: false, requireAuth: true }];
  await mkdir(accountFolder, { recursive: true });
  await writeFile(join(accountFolder, "service.json"), JSON.stringify({ domain: accountDomain, name: "Fixture accounts", baseUrl: `https://${accountDomain}/`,
    auth: [{ type: "password" }], actions: accountActions }));
  await writeFile(join(accountFolder, "actions.js"), `window.ox.install(({action}) => {
    const account = () => document.documentElement.dataset;
    action("listSessions", {invoke: () => account().signedIn === "true" ? ["a","b"].map(id=>({id,label:"Account "+id,url:"https://${accountDomain}/web/account?name="+id})) : []});
    action("login", {invoke: input => { if(input.auth.type!=="password") throw Error("Wrong authentication method");
      account().logins=String(Number(account().logins||0)+1); document.querySelector("h1").textContent="Sign in to "+account().account; return null; }});
    action("visit", {invoke: () => { account().visits=String(Number(account().visits||0)+1);
      return {account:account().account,visits:Number(account().visits),logins:Number(account().logins)}; }});
  });`);
  const secureDomain = "windows-secure-input.example";
  const secureService = "api:" + secureDomain;
  const secureFolder = join(local, "api", secureDomain);
  await mkdir(secureFolder, { recursive: true });
  await writeFile(join(secureFolder, "service.json"), JSON.stringify({ ...JSON.parse(authored), domain: secureDomain,
    name: "Protected input fixture", baseUrl: `https://${secureDomain}/secure/`, actions: [{ id: "check", label: "Check", description: "Verify protected form delivery.",
      inputSchema: { type: "object", properties: { label: { type: "string" }, code: { type: "string" }, token: { type: "string" } },
        required: ["label", "code", "token"], additionalProperties: false }, outputSchema: { type: "object", additionalProperties: { type: "string" } },
      requireApproval: true, requireAuth: false }] }));
  await writeFile(join(secureFolder, "actions.js"), `window.ox.install(({action,request}) => {
    action("check", {invoke: input => request({ path:"check", method:"POST", headers:{ Authorization:input.token }, json:{ code:input.code, label:input.label } })});
  });`);
  const staticDomain = "windows-static-key.example";
  const staticService = "api:" + staticDomain;
  const staticFolder = join(local, "api", staticDomain);
  await mkdir(staticFolder, { recursive: true });
  const staticManifest = JSON.parse(authored);
  await writeFile(join(staticFolder, "service.json"), JSON.stringify({ ...staticManifest, domain: staticDomain, name: "API credential fixture",
    baseUrl: `https://${staticDomain}/secure/`, auth: { type: "apiKey", in: "header", name: "X-Fixture-Key" },
    actions: [{ ...staticManifest.actions[0], requireAuth: true }] }));
  await writeFile(join(staticFolder, "actions.js"), `window.ox.install(({action,request}) => action("verify", {invoke: () => request({path:"credential"})}));`);
  const oauthFolder = join(local, "api", apiOAuthDomain);
  await mkdir(oauthFolder, { recursive: true });
  await writeFile(join(oauthFolder, "service.json"), JSON.stringify({ ...staticManifest, domain: apiOAuthDomain, name: "API OAuth fixture",
    description: "Connect an account to run this API service’s actions.",
    baseUrl: `https://${apiOAuthDomain}/api-oauth/`, auth: { type: "oauth2", flow: "authorizationCode", pkce: "S256",
      authorizationURL: `https://${apiOAuthDomain}/api-oauth/authorize`, tokenURL: `https://${apiOAuthDomain}/api-oauth/token`,
      clientID: apiOAuthClient, redirectURI: apiOAuthCallback, scopes: ["read"] },
    actions: [{ ...staticManifest.actions[0], requireAuth: true, outputSchema: { type: "object", required: ["status", "echo"],
      properties: { status: { type: "boolean" }, echo: { type: "string" } }, additionalProperties: false } }] }));
  await writeFile(join(oauthFolder, "actions.js"), `window.ox.install(({action,request}) => action("verify", {invoke: () => request({path:"verify"})}));`);
  const invalidDomain = "windows-invalid-service.example";
  const invalidFolder = join(local, "web", invalidDomain);
  await mkdir(invalidFolder, { recursive: true });
  await writeFile(join(invalidFolder, "service.json"), '{"invalid":');
  const mcpValidationServices = ["windows-validation.example", "windows-invalid-mcp.example"];
  for (const [index, id] of mcpValidationServices.entries()) {
    const folder = join(local, "mcp", id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "service.json"), JSON.stringify({ id, name: "MCP validation fixture", endpoint: `https://${id}/mcp`,
      transport: index === 0 ? "streamable-http" : "invalid-transport", description: null, faviconUrl: null }));
  }
  const removalDomain = "windows-local-removal.example";
  const removalService = "web:" + removalDomain;
  const removalFolder = join(local, "web", removalDomain);
  await mkdir(removalFolder, { recursive: true });
  await writeFile(join(removalFolder, "service.json"), JSON.stringify({ domain: removalDomain, name: "Local removal fixture", baseUrl: `https://${removalDomain}/`,
    actions: [{ id: "verify", label: "Verify", inputSchema: emptySchema, outputSchema: { type: "boolean" }, requireApproval: false, requireAuth: false }] }));
  await writeFile(join(removalFolder, "actions.js"), 'window.ox.install(({action}) => action("verify", {invoke: () => true}));');
  await writeFile(localPath, JSON.stringify({ ...repository, services: [...repository.services, "web:" + invalidDomain, ...searchDomains.map(domain => "web:" + domain),
    "web:" + accountDomain, secureService, staticService, apiOAuthService, conflictID, removalService, ...mcpValidationServices.map(id => "mcp:" + id)] }));
  fixtureGrant = await realpath(await mkdtemp(join(tmpdir(), "openox-files-grant-")));
  await writeFile(join(fixtureGrant, "seed.txt"), "Mounted contents");
  await writeFile(join(fixtureGrant, ".fixture"), "Mounted dotfile fixture");
  await writeFile(join(fixtureGrant, ".ox-transfer-fixture"), "Reserved transfer fixture");
  const savedProfiles = JSON.parse(await readFile(join(data, "desktop.json"), "utf8")) as { profiles: { folder: string; name: string }[] };
  const peerProfile = savedProfiles.profiles.find(profile => profile.name === "RPC scope fixture");
  assert(peerProfile, "The peer Profile fixture is missing");
  const deviceSettings = join(data, "profiles", snapshot.profile.id, "windows.json");
  const device = await readFile(deviceSettings, "utf8").then(text => JSON.parse(text), (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return {};
  });
  await writeFile(deviceSettings, JSON.stringify({ ...device, mounts: [
    { name: "Fixture Grant", folder: fixtureGrant, id: randomUUID() },
    { name: "Invalid Peer Profile Grant", folder: peerProfile.folder, id: randomUUID() },
  ] }));

  const next = await launch();
  await eventually(() => next.evaluate<boolean>("!!document.querySelector('textarea[aria-label=Message]')"), "App restart");
  const grants = (await next.evaluate<{ mounts: { name: string }[] }>(appCall("snapshot"))).mounts;
  assert(grants.length === 1 && grants[0]?.name === "Fixture Grant", "A persisted grant exposed a different Profile");
  const installed = await next.evaluate<{ id: string; name: string }[]>(appCall("services"));
  assert(installed.some(service => service.id === mcpID && service.name === renamedMCP), "The service display name did not survive restart");
  assert(installed.some(service => service.id === removalService) && installed.some(service => service.id === secureService) &&
    installed.some(service => service.id === "mcp:" + mcpValidationServices[0]) && !installed.some(service =>
      service.id === "web:" + invalidDomain || service.id === "mcp:" + mcpValidationServices[1]), "Invalid or sibling service catalog activation differed");
  const compound = await next.evaluate<{ id: string; url: string }>(appCall("serviceConnectMCP", {
    endpoint: "https://windows--mcp-fixture.example/mcp", name: "Compound MCP hostname",
  }));
  assert(compound.id === "mcp:windows-mcp-fixture.example" && compound.url === "https://windows--mcp-fixture.example/mcp", "MCP hostname normalization modified the endpoint or assigned an invalid ID");
  const send = (text: string, services: string[] = [], id?: string, temporary = false) =>
    next.evaluate<Conversation>(appCall("send", { id, text, temporary, services, attachments: [] }));
  const validation = await send(scenario("Validate Local service drafts", `const valid=await ox.service.validate({purpose:"Validate Local API service",domain:" WINDOWS-STATIC-KEY.EXAMPLE "});
const mcp=await ox.service.validate({purpose:"Validate Local MCP service",domain:"mcp:windows-validation.example"});
let broken=false, invalidMCP=false;
try { await ox.service.validate({purpose:"Validate an invalid Local draft",domain:"windows-invalid-service.example"}); } catch(error) { broken=String(error).includes("manifest is not valid JSON"); }
try { await ox.service.validate({purpose:"Check an invalid MCP transport",domain:"windows-invalid-mcp.example"}); } catch(error) { invalidMCP=String(error).includes("invalid manifest"); }
if (valid.domain!=="windows-static-key.example" || valid.valid!==true || mcp.domain!=="windows-validation.example" || mcp.valid!==true || !broken || !invalidMCP) throw Error("The Local validation contract differs: "+JSON.stringify({valid,mcp,broken,invalidMCP}));
return "LOCAL_SERVICE_VALIDATED";`));
  assert((await executed(next, validation.id, "Validate a healthy and malformed Local service through the shared execute contract")).result === "LOCAL_SERVICE_VALIDATED",
    "Local service validation failed");
  assert(await readFile(join(invalidFolder, "service.json"), "utf8") === '{"invalid":', "Validation modified an invalid service draft");
  const apiSource = join(staticFolder, "service.json");
  const originalAPI = await readFile(apiSource, "utf8");
  const apiRename = await send(scenario("Rename a Local API service", `const updated=await ox.service.update({purpose:"Rename the Local API service",domain:"windows-static-key.example",name:"Local API display name"});
if(updated.domain!=="windows-static-key.example" || updated.kind!=="api" || updated.name!=="Local API display name" || !updated.attached) throw Error("The service name result differs: "+JSON.stringify(updated));
return "API_DISPLAY_NAME_VERIFIED";`), [staticService]);
  assert((await executed(next, apiRename.id, "Shared service update renames an approved API service and retains its attachment")).result === "API_DISPLAY_NAME_VERIFIED",
    "Local API display name failed");
  assert(await readFile(apiSource, "utf8") === originalAPI, "A display-name change rewrote the Local API source");
  if (process.platform === "win32") {
    const removal = await send(scenario("Verify removing a Local service", `const removed=await ox.service.delete({purpose:"Review fixture removal",domain:"windows-local-removal.example"});
const services=await ox.service.listAttached({purpose:"Check remaining attachments"});
if (!removed.deleted || removed.source!=="local" || services.some(service=>service.domain===removed.domain)) throw Error("Incomplete Local service removal");
return "SERVICE_REMOVAL_VERIFIED";`), [removalService]);
    const approval = await eventually(async () => (await next.evaluate<{ id: string; title: string; status?: string }[]>(appCall("requests", { id: removal.id })))
      .find(item => item.title === "Remove Local service" && !item.status), "Require permission before removing the fixture service", 45000);
    assert(await readFile(join(removalFolder, "service.json"), "utf8"), "The service was removed before approval");
    await next.evaluate(appCall("respond", { id: approval.id, answer: "Allow" }));
    const removed = await executed(next, removal.id, "Approved removal completed through the execute tool and updated the conversation");
    assert(removed.result === "SERVICE_REMOVAL_VERIFIED" && !removed.conversation.services.includes(removalService), "Service removal failed: " + removed.result);
    assert(!(await readdir(join(local, "web"))).includes(removalDomain), "Approved removal left the service package in place");
  }
  const nativeTrash = process.platform === "win32" ? `
const removed=await ox.fs.rm({purpose:"Trash the copied fixture",path:"fixture-working/moved.txt"});
if (!removed.deleted) throw Error("Trash did not complete");` : "";
  const fileTurn = await send(scenario("Verify file management", `const root="fixture-working";
const made=await ox.fs.mkdir({purpose:"Make nested Profile folders",path:root+"/empty/nested",recursive:true});
await ox.fs.write({purpose:"Write Profile fixture",path:root+"/note.txt",content:"Independent working copy"});
const copied=await ox.fs.copy({purpose:"Duplicate working file",from:root+"/note.txt",to:root+"/copy.txt"});
const moved=await ox.fs.move({purpose:"Rename working copy",from:root+"/copy.txt",to:root+"/moved.txt"});
let refused=false; try { await ox.fs.move({purpose:"Check filename collision",from:root+"/note.txt",to:root+"/moved.txt"}); } catch { refused=true; }
let denied=false; try { await ox.fs.rm({purpose:"Keep the original fixture",path:root+"/note.txt"}); } catch { denied=true; }
const stat=await ox.fs.stat({purpose:"Check retained original",path:root+"/note.txt"});
if (made.type!=="directory" || copied.size!==24 || moved.name!=="moved.txt" || stat.size!==24 || !refused || !denied) throw Error("Profile file checks failed: "+JSON.stringify({made,copied,moved,stat,refused,denied}));
const find={purpose:"Find conversation text files",path:root,pattern:"**/*.txt",limit:1};
const first=await ox.fs.find(find);
const cursor=JSON.parse(first.split("[Continue with cursor: ")[1].slice(0,-1));
const second=await ox.fs.find({...find,cursor});
const match=await ox.fs.grep({purpose:"Search conversation text",path:root,pattern:"independent",literal:true,ignoreCase:true});
await ox.fs.write({purpose:"Save a UTF-8 source file",path:root+"/example.py",content:'print("hello world")'});
const source=await ox.fs.grep({purpose:"Check source file text",path:root+"/example.py",pattern:"hello",literal:true});
await ox.fs.write({purpose:"Save an ordinary dotfile",path:root+"/.fixture",content:"Profile dotfile fixture"});
const hidden=await ox.fs.find({purpose:"Find the ordinary dotfile",path:root,pattern:"**/.fixture"});
if (!first.includes("/moved.txt") || !second.includes("/note.txt") || !match.includes("/note.txt:1: Independent working copy") ||
    !source.includes("/example.py:1: print") || !hidden.includes("/.fixture")) throw Error("Profile file search failed: "+JSON.stringify({first,second,match,source,hidden}));
${nativeTrash}
await ox.fs.mkdir({purpose:"Make mounted fixture folder",path:"/mounts/Fixture Grant/transfers"});
await ox.fs.copy({purpose:"Copy mounted fixture file",from:"/mounts/Fixture Grant/seed.txt",to:"/mounts/Fixture Grant/transfers/copy.txt"});
const external=await ox.fs.move({purpose:"Rename mounted fixture copy",from:"/mounts/Fixture Grant/transfers/copy.txt",to:"/mounts/Fixture Grant/transfers/renamed.txt"});
if (external.size!==16) throw Error("Mounted file check failed");
const dotfile=await ox.fs.copy({purpose:"Copy granted dotfile",from:"/mounts/Fixture Grant/.fixture",to:"/mounts/Fixture Grant/transfers/.copy"});
if (dotfile.size!==23) throw Error("Mounted dotfile copy failed");
const mounted=await ox.fs.grep({purpose:"Search granted folder",path:"/mounts",pattern:"Mounted contents",literal:true});
if (!mounted.includes("mounts/Fixture Grant/transfers/renamed.txt:1: Mounted contents")) throw Error("Mounted file search failed: "+mounted);
const mountedHidden=await ox.fs.grep({purpose:"Search a granted dotfile",path:"/mounts",pattern:"Mounted dotfile fixture",literal:true});
if (!mountedHidden.includes("mounts/Fixture Grant/.fixture:1: Mounted dotfile fixture")) throw Error("Mounted dotfile search failed: "+mountedHidden);
const privatePath="/mounts/Fixture Grant/.ox-transfer-fixture";
let reservedDenied=false;
try { await ox.fs.stat({purpose:"Check access to private staging",path:privatePath}); } catch { reservedDenied=true; }
const privateMatch=await ox.fs.grep({purpose:"Check that staging files stay private",path:"/mounts",pattern:"Reserved transfer fixture",literal:true});
if (!reservedDenied || privateMatch.includes(".ox-transfer-fixture")) throw Error("Private mounted staging was visible");
return "FILE_MANAGEMENT_VERIFIED";`));
  const fileDecisions = [
    ["Keep the original fixture", "Deny"],
    ...(process.platform === "win32" ? [["Trash the copied fixture", "Allow"]] : []),
    ["Make mounted fixture folder", "Allow"],
    ["Copy mounted fixture file", "Allow"],
    ["Rename mounted fixture copy", "Allow"],
    ["Copy granted dotfile", "Allow"],
  ];
  for (const [detail, answer] of fileDecisions) {
    const request = await eventually(async () => {
      const result = await next.evaluate<Conversation>(appCall("conversation", { id: fileTurn.id }));
      const failure = !result.running && result.messages.findLast(message => message.role === "tool");
      if (failure) throw new Error(failure.text);
      return (await next.evaluate<{ id: string; detail: string; status?: string }[]>(appCall("requests", { id: fileTurn.id })))
        .find(item => !item.status && item.detail === detail);
    }, detail!, 45000);
    await next.evaluate(appCall("respond", { id: request.id, answer }));
  }
  assert((await executed(next, fileTurn.id, "Profile and mounted file management")).result === "FILE_MANAGEMENT_VERIFIED", "File management failed");
  const working = join(snapshot.profile.folder, "conversations", fileTurn.id, "fixture-working");
  assert(!((await readdir(join(working, "empty", "nested"))).length) && await readFile(join(working, "note.txt"), "utf8") === "Independent working copy" &&
    await readFile(join(fixtureGrant, "transfers", "renamed.txt"), "utf8") === "Mounted contents" &&
    await readFile(join(fixtureGrant, "transfers", ".copy"), "utf8") === "Mounted dotfile fixture", "The file tools published the wrong disk state");
  if (process.platform === "win32") assert(!(await readdir(working)).includes("moved.txt"), "Native trash left the renamed file in the conversation");
  if (screenshots) {
    await next.evaluate(`document.querySelector('button[aria-label="Settings"]').click()`);
    await clickSheet(currentProfile.profile.name, next);
    await clickSheet("Files", next);
    await clickSheet("Mounted folders", next);
    await clickSheet("Fixture Grant", next);
    await clickSheet("transfers", next);
    await eventually(() => next.evaluate<boolean>(`[...document.querySelectorAll(':is(dialog[open],.settings-page,.popover) .provider-row')].some(row =>
      row.innerText.includes("renamed.txt") && row.innerText.includes("16 B"))`), "Mounted file listed with its actual size after rename");
    await next.setViewport(960, 790);
    await next.screenshot("mounted-files");
    await next.send("Emulation.clearDeviceMetricsOverride");
    await next.evaluate(`(document.querySelector("dialog[open]")?.dispatchEvent(new Event("cancel",{cancelable:true})) ?? document.querySelector('[data-testid="settings.close"], button.menu-dismiss')?.click())`);
    await eventually(() => next.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");
  }
  const persisted = await next.evaluate<{ conversations: { id: string; title: string }[] }>(appCall("snapshot"));
  assert(persisted.conversations.some(value => value.title === "Verify Code Mode"), "Saved chat was lost on restart");
  assert(!persisted.conversations.some(value => value.title === "Temporary Windows check"), "Temporary chat survived restart");
  await next.evaluate(appCall("actionPolicy", { service: secureService, action: "check", value: "allow" }));
  await next.evaluate(appCall("actionPolicy", { service: "api:" + packageID, action: "verify", value: "allow" }));
  const protectedPrompt = `ox.user.input({purpose:"Request protected input",body:"Enter the fixture fields for the service.",fields:[
  {name:"label",label:"Project label"},{name:"code",label:"Verification code",kind:"code",sensitive:true,serviceID:${JSON.stringify(secureService)}},
  {name:"token",label:"Service token",secret:"fixture-token",serviceID:${JSON.stringify(secureService)}}]})`;
  const protectedTurn = await send(scenario("Verify protected form", `const fields=await ${protectedPrompt};
let denied=false; try { await ox.service.invoke({purpose:"Check service ownership",name:"api:windows-package.example:verify",input:{code:fields.code}}); } catch { denied=true; }
const reply=await ox.service.invoke({purpose:"Send fixture fields",name:${JSON.stringify(secureService + ":check")},input:fields});
const inspected=await ox.service.inspect({purpose:"Find saved references",domain:${JSON.stringify(secureService)}});
if (!denied || fields.label!=="Project Alder" || reply.code!=="[redacted]" || reply.saved!=="[redacted]" || reply.encoded!=="[redacted]" ||
  !inspected.secrets.some(item=>item.key==="fixture-token" && item.type==="token")) throw Error("Unexpected protected result: "+JSON.stringify({denied,label:fields.label,reply,secrets:inspected.secrets}));
return "FORM_VERIFIED " + fields.code.$secret;`));
  await eventually(() => next.evaluate<boolean>(`(() => { const row=[...document.querySelectorAll('.sidebar-row .sidebar-title b')].find(item=>item.textContent==='Verify protected form');
    if(!row) return false; row.closest('button').click(); return true; })()`), "Open the protected form conversation");
  await eventually(() => next.evaluate<boolean>(`!!document.querySelector('input[name="token"][type="password"]') &&
    document.querySelector('input[name="code"]')?.autocomplete==='one-time-code' && document.body.innerText.includes('windows-secure-input.example')`), "Protected form controls and destination");
  await next.screenshot("protected-service-form");
  const openForm = await eventually(async () => (await next.evaluate<{id: string; kind: string; status?: string}[]>(appCall("requests", { id: protectedTurn.id })))
    .find(item => item.kind === "form" && !item.status), "Protected request ID");
  assert(await next.evaluate<boolean>(`${appCall("respondForm", { id: openForm.id, fields: { label: "Project Alder", code: protectedCode, token: "x".repeat(16_385) } })}
    .then(()=>false,error=>String(error).includes("supported size"))`), "The form accepted an oversized credential");
  await next.evaluate(`(() => { const form=document.querySelector('.decision form.fields');
    form.elements.label.value='Project Alder'; form.elements.code.value=${JSON.stringify(protectedCode)};
    form.elements.token.value=${JSON.stringify(protectedToken)}; form.requestSubmit(); })()`);
  const savedApproval = await eventually(async () => (await next.evaluate<{ id: string; status?: string; title: string }[]>(appCall("requests", { id: protectedTurn.id })))
    .find(request => request.title === "Use saved secret" && !request.status), "Approval for the scoped saved credential", 45000);
  await next.evaluate(appCall("respond", { id: savedApproval.id, answer: "Allow" }));
  const outcome = await executed(next, protectedTurn.id, "Protected form delivery");
  const serialized = JSON.stringify(outcome.conversation);
  const reference = /^FORM_VERIFIED (ox\.input\.[a-f0-9-]{36})$/.exec(outcome.result)?.[1];
  assert(reference && protectedRequests === 1 &&
    !serialized.includes(protectedCode) && !serialized.includes(protectedToken) && !serialized.includes(Buffer.from(protectedToken).toString("base64url")),
    "The protected action did not return the expected safe result: " + outcome.result);
  await send(scenario("Verify expired protected form", `try { await ox.service.invoke({purpose:"Check expired reference",name:${JSON.stringify(secureService + ":check")},input:{label:"Project Alder",
  code:{$secret:${JSON.stringify(reference)}}, token:{$secret:"fixture-token",field:"token"}}}); return "FORM_REUSED"; } catch { return "FORM_EXPIRED"; }`), [], protectedTurn.id);
  assert((await executed(next, protectedTurn.id, "Previous protected input expired")).result === "FORM_EXPIRED", "A previous protected input was reusable");
  const cancelledForm = await send(scenario("Verify cancel protected form", `try { await ${protectedPrompt}; return "FORM_SUBMITTED"; } catch { return "FORM_CANCELLED"; }`));
  const cancelRequest = await eventually(async () => (await next.evaluate<{id: string; kind: string; status?: string}[]>(appCall("requests", { id: cancelledForm.id })))
    .find(item => item.kind === "form" && !item.status), "Second protected form awaits cancellation");
  await next.evaluate(appCall("respond", { id: cancelRequest.id, answer: "Cancel" }));
  assert((await executed(next, cancelledForm.id, "Protected form cancelled")).result === "FORM_CANCELLED", "Cancelling the protected form did not reject the request");
  assert(protectedRequests === 1, "A cancelled or expired input reached the API");
  for (const action of ["credentialStatus", "configureCredentials", "verify"]) {
    await next.evaluate(appCall("actionPolicy", { service: staticService, action, value: "allow" }));
  }
  const staticTurn = await send(scenario("Verify API credential setup", `const invoke = action => ox.service.invoke({purpose:"Configure fixture service",name:"api:windows-static-key.example:"+action});
const before = await invoke("credentialStatus"); const configured = await invoke("configureCredentials");
const after = await invoke("credentialStatus"); const verified = await invoke("verify");
if(before.state!=="notConfigured" || !configured.completed || after.state!=="configured" || verified !== true) throw Error("Unexpected credential setup: "+JSON.stringify({before,configured,after,verified}));
return "STATIC_CREDENTIAL_VERIFIED";`));
  const credentialForm = await eventually(async () => (await next.evaluate<{id: string; kind: string; status?: string}[]>(appCall("requests", { id: staticTurn.id })))
    .find(item => item.kind === "form" && !item.status), "API credential configuration request");
  await next.evaluate(appCall("respondForm", { id: credentialForm.id, fields: { credential: configuredKey } }));
  const staticOutcome = await executed(next, staticTurn.id, "API credential setup");
  assert(staticOutcome.result === "STATIC_CREDENTIAL_VERIFIED" && configuredRequests === 1 &&
    !JSON.stringify(staticOutcome.conversation).includes(configuredKey), "API credential setup did not authorize the declared service safely");
  for (const action of ["credentialStatus", "configureCredentials", "verify"]) {
    await next.evaluate(appCall("actionPolicy", { service: apiOAuthService, action, value: "allow" }));
  }
  assert((await next.evaluate<{ mode: string; state: string }>(appCall("serviceAPICredential", { id: apiOAuthService }))).state === "notConfigured",
    "A new OAuth service incorrectly had a configured account");
  await next.evaluate(`document.querySelector('button[aria-label="Settings"]').click()`);
  await clickSheet("Services", next);
  await clickSheet("API OAuth fixture", next);
  await clickSheet("Connect Account", next);
  const oauthTarget = await eventually(async () => (await debugTargets()).find(target => target.url.startsWith("https://" + apiOAuthDomain + "/api-oauth/authorize?")),
    "API account browser window");
  const oauthBrowser = await connectDebugger(oauthTarget.webSocketDebuggerUrl);
  await eventually(() => oauthBrowser.evaluate<boolean>('!!document.querySelector("#wrong")'), "API account authorization page loaded");
  await oauthBrowser.evaluate('document.querySelector("#wrong").click()');
  await wait(250);
  assert(apiOAuthExchanges === 0, "API OAuth accepted an invalid callback state");
  await oauthBrowser.evaluate('document.querySelector("#frame").click()');
  await wait(250);
  assert(apiOAuthExchanges === 0, "API OAuth accepted a callback in an embedded frame");
  await oauthBrowser.evaluate('document.querySelector("#approve").click()').catch(() => {});
  await eventually(() => next.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes("Account configured")`), "API OAuth callback");
  oauthBrowser.socket.close();
  assert(Number(apiOAuthExchanges) === 1, "The API account did not complete authorization");
  await next.setViewport(960, 790);
  await next.screenshot("api-oauth-account");
  await next.send("Emulation.clearDeviceMetricsOverride");
  await next.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await next.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  const websiteID = "web:" + accountDomain;
  const websitePassword = "website-fixture-" + randomUUID();
  await eventually(() => next.evaluate<boolean>(`!document.querySelector("[data-leaving]")`), "Close animation");
  await next.evaluate(`if (!document.querySelector(".settings-page")) document.querySelector('button[aria-label="Settings"]').click()`);
  await clickSheet("Services", next);
  await clickSheet("Fixture accounts", next);
  await clickSheet("Add Website Account", next);
  await eventually(() => next.evaluate<boolean>(`!!document.querySelector(':is(dialog[open],.settings-page,.popover) input[name="password"][type="password"]') &&
    document.querySelector(':is(dialog[open],.settings-page,.popover) input[name="username"]')?.autocomplete === "username" &&
    document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes(${JSON.stringify("https://" + accountDomain)})`), "Website account form and destination");
  await next.evaluate(`document.querySelector('.toast button[aria-label="Dismiss"]')?.click()`);
  await next.setViewport(960, 790);
  await next.screenshot("website-account");
  await next.send("Emulation.clearDeviceMetricsOverride");
  await next.evaluate(`(() => {
    const form = document.querySelector(':is(dialog[open],.settings-page,.popover) form.fields');
    form.elements.name.value = "Fixture login";
    form.elements.username.value = "fixture-account";
    form.elements.password.value = ${JSON.stringify(websitePassword)};
    form.requestSubmit();
  })()`);
  const savedWebsite = await eventually(async () => {
    const value = await next.evaluate<{ destination: string; accounts: { key: string; displayName: string }[] }>(appCall("serviceWebsiteAccounts", { id: websiteID }));
    return value.accounts.length === 1 && value;
  }, "Website account stored through Service Settings");
  assert(savedWebsite.destination === "https://" + accountDomain && savedWebsite.accounts[0]?.displayName === "Fixture login" &&
    !JSON.stringify(savedWebsite).includes(websitePassword) && !JSON.stringify(savedWebsite).includes("fixture-account"),
    "Website account display metadata exposed protected fields");
  await next.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await next.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  const apiStatus = appCall("serviceInvoke", { id: apiOAuthService, action: "credentialStatus", args: {} });
  assert((await next.evaluate<{ state: string }>(apiStatus)).state === "configured", "OAuth credentials were not stored");
  const apiVerify = appCall("serviceInvoke", { id: apiOAuthService, action: "verify", args: {} });
  const verified = await next.evaluate<{ status: boolean; echo: string }[]>(`Promise.all([${apiVerify}, ${apiVerify}])`);
  assert(verified.every(value => value.status && value.echo === "[redacted]") && Number(apiOAuthExchanges) === 2 && apiOAuthRequests === 2,
    "Parallel API actions did not share a refresh or protect output.");
  apiOAuthRevoked = true;
  assert(await next.evaluate<boolean>(`${apiVerify}.then(()=>false,()=>true)`) && Number(apiOAuthRequests) === 3 && Number(apiOAuthExchanges) === 2 &&
    (await next.evaluate<{ state: string }>(apiStatus)).state === "notConfigured", "A rejected account was replayed or still shown as configured");
  const { items: migrated } = await next.evaluate<{ items: { id: string; status: string }[] }>(appCall("schedules"));
  assert(migrated.some(item => item.id === scheduleID && item.status === "completed"), "Shared schedule state was lost on restart");
  assert(migrated.some(item => item.id === weekly.id && item.status === "completed"), "Conditional schedule completion was lost on restart");
  const localServices = JSON.parse(await readFile(join(local, "repository.json"), "utf8")) as { services: string[] };
  assert(localServices.services.includes("api:legacy-service.example"), "Existing Windows service was not moved into the shared repository layout");
  const discoverMCP = appCall("serviceInvoke", { id: mcpID, action: "list", args: {}, conversation: selected.id });
  const approveMCP = async (detail: string) => {
    const pending = await eventually(async () => (await next.evaluate<{ id: string; status?: string; detail: string }[]>(appCall("requests", { id: selected.id })))
      .find(item => !item.status && item.detail === detail), detail);
    await next.evaluate(appCall("respond", { id: pending.id, answer: "Allow" }));
  };
  await next.evaluate(`window.mcpResult = null; void ${discoverMCP}.then(value => { window.mcpResult = value; }, error => { window.mcpResult = String(error); });`);
  await approveMCP("Connect to this MCP server");
  await approveMCP("Authorize this service in your browser.");
  const opened = await eventually(async () => JSON.parse(await readFile(join(data, "mcp-sign-in.json"), "utf8")) as { url: string }, "MCP browser authorization");
  const signIn = new URL(opened.url);
  assert(signIn.origin === mcpOrigin, "MCP sign-in opened an unexpected authorization server");
  const redirect = await fetch(new URL(signIn.pathname + signIn.search, fixtureOrigin), { redirect: "manual" });
  const validCallback = new URL(redirect.headers.get("location")!);
  const invalidMCPCallback = new URL(validCallback);
  invalidMCPCallback.searchParams.set("state", "wrong-state");
  assert((await fetch(invalidMCPCallback)).status === 400, "MCP accepted a callback without matching state");
  assert((await fetch(validCallback)).ok, "MCP rejected the expected callback");
  const discovery = await eventually(() => next.evaluate<{ tools?: { name: string }[] } | string>("window.mcpResult"), "MCP tool discovery after OAuth");
  assert(typeof discovery !== "string" && discovery.tools?.[0]?.name === "verify" && registrationCount === 1 && tokenCount === 1, "MCP OAuth did not connect and discover tools: " + JSON.stringify(discovery));
  requiredAccess = "mcp-fixture-access-renewed";
  const invokeMCP = appCall("serviceInvoke", { id: mcpID, action: "verify", args: {}, conversation: selected.id });
  await next.evaluate(`window.mcpResult = null; void ${invokeMCP}.then(value => { window.mcpResult = value; }, error => { window.mcpResult = String(error); });`);
  await approveMCP("Run the MCP action verify");
  const invoked = await eventually(() => next.evaluate<{ text: string }[] | string>("window.mcpResult"), "MCP tool retry after OAuth refresh");
  assert(typeof invoked !== "string" && invoked[0]?.text === "MCP verified" && Number(tokenCount) === 2, "MCP did not refresh its token and continue the action: " + JSON.stringify(invoked));
  const companion = join(dirname(mcpSource), "notes.md");
  await writeFile(companion, "Local MCP notes\n");
  const mcpSettings = async () => (await next.evaluate<{ id: string; name: string; url: string; transport: string; revision: string }[]>(appCall("services")))
    .find(service => service.id === mcpID)!;
  const originalConnection = await mcpSettings();
  const editMCP = (endpoint: string, revision: string, transport?: string) => appCall("serviceConnectMCP", { endpoint, replace: mcpID, revision, transport });
  await next.evaluate(appCall("actionPolicy", { service: mcpID, action: "verify", value: "allow" }));
  await next.evaluate(editMCP(originalConnection.url, originalConnection.revision, "sse"));
  const changedTransport = await mcpSettings();
  const mcpAuthorized = appCall("serviceMCPAuthorization", { id: mcpID });
  assert(changedTransport.id === mcpID && changedTransport.name === renamedMCP && changedTransport.transport === "sse" && await next.evaluate<boolean>(mcpAuthorized),
    "Changing the transport altered the MCP identity, display name, or authorization");
  assert(await readFile(companion, "utf8") === "Local MCP notes\n" &&
    (await next.evaluate<{ selected: string }>(appCall("actionPolicy", { service: mcpID, action: "verify" }))).selected === "inherit", "MCP editing dropped a companion file or retained previous action approvals");
  assert(await next.evaluate<boolean>(`${editMCP(originalConnection.url, originalConnection.revision, "auto")}.then(()=>false,()=>true)`), "A stale MCP edit was accepted");
  await next.evaluate(editMCP(originalConnection.url, changedTransport.revision, "auto"));
  await next.evaluate(`window.mcpResult = null; void ${invokeMCP}.then(value => { window.mcpResult = value; }, error => { window.mcpResult = String(error); });`);
  await approveMCP("Run the MCP action verify");
  const edited = await eventually(() => next.evaluate<{ text: string }[] | string>("window.mcpResult"), "MCP service works again after changing transport");
  assert(typeof edited !== "string" && edited[0]?.text === "MCP verified" && Number(registrationCount) === 1 && Number(tokenCount) === 2, "The transport edit replaced the saved account");
  const filesChat = await send(scenario("Verify connected service files", `const folder = ${JSON.stringify("/services/" + mcpID.slice("mcp:".length))};
const found = await ox.fs.find({purpose:"Find service files",path:folder,pattern:"**/*.md"});
const text = await ox.fs.read({purpose:"Read service file",path:folder + "/resources/notes/team/plan.md"});
const hits = await ox.fs.grep({purpose:"Search service files",path:folder,pattern:"file verified"});
const kept = await ox.fs.attach({purpose:"Attach service file",path:folder + "/resources/notes/team/plan.md"}).then(() => "attached", error => String(error));
let readOnly = false;
try { await ox.fs.write({purpose:"Change service file",path:folder + "/resources/notes/team/plan.md",content:"Changed"}); } catch { readOnly = true; }
if (!JSON.stringify(found).includes("plan.md") || !JSON.stringify(text).includes("MCP file verified") || !JSON.stringify(hits).includes("plan.md") || kept !== "attached" || !readOnly) throw Error(JSON.stringify({found,text,hits,kept,readOnly}));
return "SERVICE_FILES_VERIFIED";`), [mcpID]);
  assert((await executed(next, filesChat.id, "Connected service files")).result === "SERVICE_FILES_VERIFIED", "Connected service files failed");
  const webChat = await send(scenario("Verify web fetching", `const start = ${JSON.stringify(webOrigin)};
const fetch = (path, options) => ox.web.fetch({purpose:"Read fixture",url:start+path,options});
const [html, feed, pdf, sample, japanese, multipleChoices, missingLocation] = await Promise.all([fetch("/web/redirect"),fetch("/web/feed"),fetch("/web/document",{maxPages:1}),
  fetch("/web/text",{maxBytes:3}),fetch("/web/japanese-document"),fetch("/web/multiple-choices"),fetch("/web/no-location")]);
let blocked = false;
try { await fetch("/web/blocked"); } catch { blocked = true; }
const fixtures = { html:html.kind === "html" && html.redirected && html.text.includes("This fixture article verifies") && !html.headers["set-cookie"],
  feed:feed.kind === "feed" && feed.feed.entries[0].title === "New entry" && feed.text === null,
  pdf:pdf.kind === "pdf" && pdf.text?.includes("Web PDF fixture") && !pdf.text.includes("Second PDF page") && pdf.truncated,
  sample:sample.truncated && sample.text === "ab", japanese:japanese.text?.includes("日本"), blocked,
  multipleChoices:multipleChoices.status === 300 && !multipleChoices.redirected && multipleChoices.text === "Multiple representations",
  missingLocation:missingLocation.status === 307 && !missingLocation.redirected };
if (!Object.values(fixtures).every(Boolean)) throw Error("Web fetch cases failed: "+JSON.stringify({fixtures,pdf,sample}));
return "WEB_FETCH_VERIFIED";`));
  assert((await executed(next, webChat.id, "Public web fetching", 55000)).result === "WEB_FETCH_VERIFIED", "Web fetching failed");
  for (const domain of searchDomains) await next.evaluate(appCall("actionPolicy", { service: "web:" + domain, action: "search", value: "allow" }));
  const searchChat = await send(scenario("Verify web search", `const inventory=await ox.service.list({purpose:"Inspect fixture service sources",kind:"web"});
const invalid=inventory.find(item=>item.domain==="windows-invalid-service.example");
const valid=inventory.find(item=>item.domain==="windows-search-a.example");
if (!invalid?.validationError || invalid.repositoryProvenance!=="local" ||
    invalid.manifestPath!=="repositories/local/web/windows-invalid-service.example/service.json" ||
    !valid?.manifestPath?.endsWith("/windows-search-a.example/service.json")) throw Error("The service source inventory is incomplete: "+JSON.stringify({invalid,valid}));
const result = await ox.web.search({purpose:"Search fixture services",query:"library + tools",limit:2,
  domains:["windows-search-a.example","missing-search.example","windows-search-b.example"]});
const passed = result.query === "library + tools" && result.results.length === 2 && result.errors[0].code === "search_unsupported" &&
  result.results.every(page => page.items.length === 1 && page.items[0].data.source === "fixture" && page.nextCursor === "next") &&
  result.mergedResults.length === 1 && result.mergedResults[0].sources.length === 2;
if (!passed) throw Error("Web search cases failed: "+JSON.stringify(result));
return "WEB_SEARCH_VERIFIED";`));
  const searchResult = await executed(next, searchChat.id, "Multi-service web search", 55000);
  assert(searchResult.result === "WEB_SEARCH_VERIFIED" && searchDomains.every(domain => searchResult.conversation.services.includes("web:" + domain)),
    "Web search did not attach the searched services");
  await next.evaluate(appCall("actionPolicy", { value: "block" }));
  const deniedBrowser = await send(scenario("Verify browser permission", `try { await ox.web.browser.newPage({purpose:"Check blocked navigation",url:${JSON.stringify("https://" + accountDomain + "/web/account?name=a")}}); return "opened"; }
catch (error) { if (String(error).includes("blocked by your action permissions")) return "BROWSER_BLOCKED"; throw error; }`));
  assert((await executed(next, deniedBrowser.id, "Browser action policy", 55000)).result === "BROWSER_BLOCKED" && accountLoads.length === 0,
    "The blocked policy did not stop Browser navigation");
  await next.evaluate(appCall("actionPolicy", { value: "inherit" }));
  for (const action of accountActions) await next.evaluate(appCall("actionPolicy", { service: "web:" + accountDomain, action: action.id, value: "allow" }));
  const live = await send(scenario("Verify live browser", `const purpose = "Verify live browser";
const start = ${JSON.stringify("https://" + accountDomain)};
const service = await ox.service.inspect({purpose,domain:"windows-session.example"});
if (service.auth?.[0]?.type!=="password" || !service.standardActions.includes("login") || !service.actions.visit?.outputSchema) throw Error("Service inspection omitted login methods or action schema: "+JSON.stringify(service));
const page = await ox.web.browser.newPage({purpose,url:start+"/web/account?name=b"});
const state = await ox.web.browser.frames({purpose,pageId:page.pageId});
if (!state.frames.some(item=>item.id===page.mainFrameId && item.isMainFrame) || !state.frames.some(item=>item.parentId===page.mainFrameId)) throw Error("Frame discovery failed");
const snapshot = await ox.web.browser.snapshot({purpose,frameId:page.mainFrameId});
if (snapshot.document.headings[0] !== "Account b" || JSON.stringify(snapshot).includes("private field contents")) throw Error("Snapshot leaked a field or used the wrong document");
const child = state.frames.find(frame=>frame.parentId===page.mainFrameId);
const heading = await ox.web.browser.evaluate({purpose,frameId:child.id,script:"return document.querySelector('h2').textContent;"});
if (heading!=="Account iframe") throw Error("Browser evaluation used the wrong frame");
const invoke = (action,frameId,input,session) => ox.service.invoke({purpose,name:"web:windows-session.example:"+action,frameId,input,session});
let unadvertised = false;
try { await invoke("login",page.mainFrameId,{auth:{type:"unsupported"}}); } catch { unadvertised = true; }
const login = await invoke("login",page.mainFrameId,{auth:service.auth[0]});
if (!unadvertised || login.interaction!=="automatic" || login.authentication!=="unverified" || login.page?.pageID!==page.pageId || login.page.document.headings[0]!=="Sign in to b") throw Error("Login did not prepare the exact live page: "+JSON.stringify(login));
const handoff = await ox.web.browser.showPage({purpose,pageId:page.pageId});
if (handoff.status !== "completed") throw Error("Expected Done");
const fresh = (await ox.web.browser.frames({purpose,pageId:page.pageId})).frames.find(frame=>frame.isMainFrame);
const sessions = await invoke("listSessions",fresh.id,{});
let wrongAccount = false;
try { await invoke("visit",fresh.id,{},sessions[0]); } catch (error) { wrongAccount = String(error).includes("website account could not be verified"); }
const result = await invoke("visit",fresh.id,{},sessions[1]);
if (!wrongAccount || result.account!=="b" || result.visits!==1 || result.logins!==1) throw Error("Account or action continuity failed: "+JSON.stringify(result));
await ox.web.browser.goto({purpose,pageId:page.pageId,url:start+"/web/account?name=a"});
let staleFrame = false;
try { await invoke("visit",fresh.id,{},sessions[1]); } catch { staleFrame = true; }
if (!staleFrame) throw Error("Stale frame executed");
const cancel = await ox.web.browser.showPage({purpose,pageId:page.pageId});
if (cancel.status!=="cancelled") throw Error("Expected Cancel");
await ox.web.browser.close({purpose,pageId:page.pageId});
return "LIVE_BROWSER_VERIFIED";`));
  await next.setViewport(1120, 790);
  await eventually(() => next.evaluate<boolean>(`(() => {
    const title = [...document.querySelectorAll('.sidebar-row .sidebar-title b')].find(item => item.textContent === 'Verify live browser');
    if (!title) return false;
    title.closest('button').click();
    return true;
  })()`), "Open the live browser conversation");
  const browserApproval = await eventually(async () => {
    const pending = (await next.evaluate<{ id: string; status?: string; title: string }[]>(appCall("requests", { id: live.id })))
      .find(item => !item.status && item.title === "Browser access to " + accountDomain);
    if (pending) return pending;
    const conversation = await next.evaluate<Conversation>(appCall("conversation", { id: live.id }));
    const failure = conversation.messages.find(message => message.role === "tool" && message.text.startsWith("Script failed"));
    if (failure) throw new Error(failure.text);
  }, "Browser site authorization");
  await next.evaluate(appCall("respond", { id: browserApproval.id, answer: "Allow" }));
  const accountView = async (name: string) => {
    const target = await eventually(async () => {
      const conversation = await next.evaluate<{ running: boolean; messages: { role: string; text: string }[] }>(appCall("conversation", { id: live.id }));
      const failure = !conversation.running && conversation.messages.find(message => message.role === "tool" && message.text.startsWith("Script failed"));
      if (failure) throw new Error(failure.text);
      return (await debugTargets()).find(item => item.type === "page" && item.url === "https://" + accountDomain + "/web/account?name=" + name);
    }, "Prepared account " + name);
    return { id: target.id, ...await connectDebugger(target.webSocketDebuggerUrl) };
  };
  const handoffReady = (account: string) => eventually(async () => {
    const pending = (await next.evaluate<{ id: string; status?: string; kind: string }[]>(appCall("requests", { id: live.id })))
      .find(item => item.kind === "handoff" && !item.status);
    if (pending) return pending;
    const result = await next.evaluate<Conversation>(appCall("conversation", { id: live.id }));
    const failed = !result.running && result.messages.find(message => message.role === "tool" && message.text.startsWith("Script failed"));
    if (failed) throw new Error(failed.text);
  }, "Native browser handoff for account " + account);
  const handoffAction = (label: "Done" | "Cancel") => eventually(() => next.evaluate<boolean>(`(() => {
    const card = [...document.querySelectorAll('.decision')].find(item => item.getAttribute('data-state') === 'open' && item.querySelector('h3')?.textContent === 'Continue in Ox Browser' && item.querySelector('.card-actions'));
    const button = [...(card?.querySelectorAll('button') ?? [])].find(item => item.textContent === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`), "Choose " + label + " in the browser handoff card");
  const accountB = await accountView("b");
  try {
    await eventually(async () => {
      const conversation = await next.evaluate<{ running: boolean; messages: { role: string; text: string }[] }>(appCall("conversation", { id: live.id }));
      const failure = !conversation.running && conversation.messages.find(message => message.role === "tool" && message.text.startsWith("Script failed"));
      if (failure) throw new Error(failure.text);
      return accountB.evaluate<boolean>(`document.querySelector('h1').textContent === 'Sign in to b'`);
    }, "Service login preparation");
    await handoffReady("b");
    await eventually(() => next.evaluate<boolean>(`[...document.querySelectorAll('.decision h3')].some(item => item.textContent === 'Continue in Ox Browser')`), "Browser handoff card");
    await next.screenshot("browser-handoff", false);
    await accountB.send("Runtime.evaluate", { expression: `window.open('/web/account-popup','fixture-provider'); true`, userGesture: true });
    const popupTarget = await eventually(async () => (await debugTargets()).find(item => item.type === "page" && item.url === "https://" + accountDomain + "/web/account-popup"), "Browser provider popup");
    const popup = await connectDebugger(popupTarget.webSocketDebuggerUrl);
    try {
      await eventually(() => popup.evaluate<boolean>(`document.querySelector('h1')?.textContent === 'Provider sign-in'`), "Provider sign-in document");
      assert(await popup.evaluate<boolean>(`window.opener?.document.documentElement.dataset.account === 'b'`), "Handoff popup lost its parent account");
    } finally { popup.socket.close(); }
    await accountB.evaluate(`document.querySelector('button').click()`);
    await handoffAction("Done");
    await eventually(async () => !(await debugTargets()).some(item => item.id === popupTarget.id), "Browser popup closed after handoff");
  } finally { accountB.socket.close(); }
  const accountA = await accountView("a");
  try {
    assert(accountA.id === accountB.id, "Browser handoff or navigation changed the live tab");
    await handoffReady("a");
    await handoffAction("Cancel");
  } finally { accountA.socket.close(); }
  assert((await executed(next, live.id, "Live browser handoff and same-account action", 55000)).result === "LIVE_BROWSER_VERIFIED" &&
    accountLoads.join(",") === "b,a" && popupLoads === 1, "Account loads " + accountLoads.join(",") + " and " + popupLoads + " provider popups");
  const exportRun = async (temporary: boolean) => {
    const title = temporary ? "Verify temporary browser exports" : "Verify browser exports";
    const created = await send(scenario(title, `const purpose = "Verify Browser export";
const page = await ox.web.browser.newPage({purpose,url:${JSON.stringify(browserOrigin + "/web/export")}});
const args = {purpose,pageId:page.pageId};
const rejects = async (operation, expected) => {
  try { await operation(); } catch (error) { if(String(error).includes(expected)) return; throw error; }
  throw Error("The export should have failed");
};
${temporary ? `
await rejects(()=>ox.web.browser.screenshot({...args,filename:"Never saved"}), "Temporary conversations");
const screenshot = await ox.web.browser.screenshot(args);
if(screenshot.file!==null || !screenshot.attached) throw Error("Missing temporary image attachment");
` : `
await rejects(()=>ox.web.browser.screenshot({...args,filename:"../Escape"}), "file basename");
await rejects(()=>ox.web.browser.screenshot({...args,filename:"Denied"}), "denied this action");
const screenshot = await ox.web.browser.screenshot({...args,filename:"Fixture screenshot"});
if(screenshot.file!=="Fixture screenshot.png" || screenshot.contentType!=="image/png" || screenshot.height<=screenshot.width
   || screenshot.height>1568 || !screenshot.attached) throw Error("Unexpected screenshot: "+JSON.stringify(screenshot));
const pdf = await ox.web.browser.pdf({...args,filename:"Fixture report.pdf"});
if(pdf.file!=="Fixture report.pdf" || pdf.contentType!=="application/pdf" || pdf.pages<2 || !pdf.attached)
  throw Error("Unexpected PDF: "+JSON.stringify(pdf));
const again = await ox.web.browser.pdf({...args,filename:"Fixture report.pdf"});
if(again.file!=="Fixture report 2.pdf") throw Error("A repeated export did not get the next available name: "+JSON.stringify(again));
const transientPDF = await ox.web.browser.pdf(args);
const transientPNG = await ox.web.browser.screenshot(args);
if(transientPDF.file!==null || transientPNG.file!==null || !transientPDF.attached || !transientPNG.attached)
  throw Error("Missing transient exports");
`}
await ox.web.browser.close(args);
return "BROWSER_EXPORTS_VERIFIED";`), [], undefined, temporary);
    const approve = async (answer: "Allow" | "Deny", after?: string) => {
      const request = await eventually(async () => (await next.evaluate<{ id: string; status?: string; title: string }[]>(appCall("requests", { id: created.id })))
        .find(item => !item.status && item.id !== after && item.title === "Browser access to windows-browser.example"), "Export site authorization");
      await next.evaluate(appCall("respond", { id: request.id, answer }));
      return request.id;
    };
    const denied = temporary ? undefined : await approve("Deny");
    await approve("Allow", denied);
    const result = await executed(next, created.id, "Browser export files and transient model attachments", 55000);
    assert(result.result === "BROWSER_EXPORTS_VERIFIED", "Browser exports failed");
    return created.id;
  };
  const browserExport = await exportRun(false);
  const exportedFolder = join(snapshot.profile.folder, "conversations", browserExport);
  const exportNames = (await readdir(exportedFolder)).sort();
  const transientMedia = exportNames.filter(name => name.startsWith("media-"));
  assert(exportNames.filter(name => !name.startsWith("media-")).join("|") === "Fixture report 2.pdf|Fixture report.pdf|Fixture screenshot.png" &&
    transientMedia.length === 2 && transientMedia.some(name => name.endsWith(".png")) && transientMedia.some(name => name.endsWith(".txt")),
    "Browser exports saved denied files or lost the transient model attachments: " + exportNames.join("|"));
  const png = "data:image/png;base64," + (await readFile(join(exportedFolder, "Fixture screenshot.png"))).toString("base64");
  const image = await next.evaluate<{ width: number; height: number; pixel: number[] }>(`(async()=>{
    const url = await ${appCall("attachmentPreview", { id: `conversations/${browserExport}/Fixture screenshot.png` })};
    const preview = new Image(); preview.src = url; await preview.decode();
    const image = new Image(); image.src = ${JSON.stringify(png)}; await image.decode();
    if (image.width !== preview.width || image.height !== preview.height) throw Error("The file preview did not open the exported image");
    const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
    const ctx = canvas.getContext("2d"); ctx.drawImage(image,0,0);
    return {width:image.width,height:image.height,pixel:[...ctx.getImageData(Math.floor(image.width/2),Math.floor(image.height*.96),1,1).data]};
  })()`);
  assert(image.height > image.width && image.height <= 1568 && [18, 94, 222].every((value, index) => Math.abs(image.pixel[index] - value) <= 3),
    "The screenshot omitted the bottom of the tall page or used the wrong colors: " + JSON.stringify(image));
  assert((await readFile(join(exportedFolder, "Fixture report.pdf"))).subarray(0, 5).toString() === "%PDF-", "The named export was not a PDF");
  if (screenshots) {
    await eventually(() => next.evaluate<boolean>(`(() => {
      const title = [...document.querySelectorAll('.sidebar-row .sidebar-title b')].find(item => item.textContent === 'Verify browser exports');
      if (!title) return false;
      title.closest('button').click();
      return true;
    })()`), "Open the Browser export conversation");
    await eventually(() => next.evaluate<boolean>(`document.querySelector('.transcript')?.innerText.includes('BROWSER_EXPORTS_VERIFIED')`),
      "Show the Browser export result in the transcript");
    await next.screenshot("browser-export");
  }
  const temporaryExport = await exportRun(true);
  assert(!(await readdir(join(snapshot.profile.folder, "conversations"))).includes(temporaryExport), "A temporary export created a durable conversation folder");
  const recording = await send(scenario("Verify browser recording", `const purpose = "Verify Browser recording";
const url = ${JSON.stringify(browserOrigin + "/web/events")};
const page = await ox.web.browser.newPage({purpose,url,networkContent:"embed"});
const args = {purpose,pageId:page.pageId};
const fail = message => { throw Error(message); };
const initial = await ox.web.browser.events(args);
if (!initial.recording || !initial.events.some(event => event.text === "first-load fixture" && event.frameId === page.mainFrameId))
  fail("The recorder missed the first document");
const awaited = ox.web.browser.waitForEvent({...args,event:"response",timeoutMs:4500});
await ox.web.browser.evaluate({purpose,frameId:page.mainFrameId,
  script:'document.querySelector("button").click(); return true;'});
const response = await awaited;
const tail = await ox.web.browser.events({...args,after:initial.nextCursor});
const request = tail.events.find(event => event.event === "request" && event.hasBody);
if (!request || !response.hasBody || tail.events.some(event => event.text === "first-load fixture") || JSON.stringify(tail).includes("fixture-url-secret"))
  fail("The event cursor or body-free metadata is invalid");
if (request.requestHeaders.authorization !== "[REDACTED]" || request.requestBody !== undefined) fail("Request metadata exposed a body or credential");
const raw = await ox.web.browser.readEventBody({...args,id:response.id,mode:"raw"});
const shape = await ox.web.browser.readEventBody({...args,id:request.id,mode:"shape"});
if (JSON.parse(raw.responseBody).sessionToken !== "[REDACTED]" || shape.requestShape.properties.count.type !== "number" ||
  shape.bodyCoverage.request.status !== "json" || JSON.stringify(shape).includes("fixture-request-secret")) fail("Unexpected body redaction or shape");
const reload = await ox.web.browser.addInitScript({...args,domains:["windows-browser.example"],
  script:'addEventListener("DOMContentLoaded",()=>{document.documentElement.dataset.oxInitFixture="yes";},{once:true});'});
const frames = await ox.web.browser.frames(args);
const main = frames.frames.find(frame => frame.isMainFrame);
const marker = await ox.web.browser.evaluate({purpose,frameId:main.id,script:"return document.documentElement.dataset.oxInitFixture;"});
if (reload.url !== url || marker !== "yes" || main.id === page.mainFrameId) fail("The domain-scoped init script did not reload into a fresh document");
const other = await ox.web.browser.newPage({purpose,url});
const otherArgs = {purpose,pageId:other.pageId};
let rejected = false;
try { await ox.web.browser.events({...otherArgs,after:tail.nextCursor}); } catch (error) { rejected = String(error).includes("belongs to another page"); }
if (!rejected) fail("Another page accepted this page's cursor");
await ox.web.browser.close(otherArgs);
await ox.web.browser.close(args);
return "BROWSER_EVENTS_VERIFIED";`));
  const recordingApproval = await eventually(async () => (await next.evaluate<{ id: string; status?: string; title: string }[]>(
    appCall("requests", { id: recording.id }))).find(item => !item.status && item.title === "Browser access to windows-browser.example"), "Browser recording site authorization");
  await next.evaluate(appCall("respond", { id: recordingApproval.id, answer: "Allow" }));
  assert((await executed(next, recording.id, "Browser events and document-start scripts", 55000)).result === "BROWSER_EVENTS_VERIFIED", "Browser recording failed");
  const sandbox = await send(scenario("Verify execute sandbox", `await ox.fs.write({purpose:"Save a fixture file",path:"sandbox-fixture.txt",content:"false"});
const file = await ox.fs.read({purpose:"Read the fixture file",path:"sandbox-fixture.txt"});
const found = await ox.fs.find({purpose:"Find the sandbox fixture",pattern:"**/sandbox-fixture.txt"});
const matches = await ox.fs.grep({purpose:"Search the sandbox fixture",path:"sandbox-fixture.txt",pattern:"^false$"});
let protectedState = false;
try { await ox.fs.read({purpose:"Check Profile storage scope",path:"/.ox/state.sqlite"}); } catch { protectedState = true; }
return {file,found,matches,protectedState,node:typeof process,network:typeof fetch,require:typeof require};`));
  const isolation = (await executed(next, sandbox.id, "Execute sandbox isolation")).json<{ file: string; found: string; matches: string; protectedState: boolean; node: string; network: string; require: string }>();
  assert(isolation.file === "false" && isolation.found.endsWith("/sandbox-fixture.txt") && isolation.matches.endsWith("/sandbox-fixture.txt:1: false") &&
    isolation.protectedState && isolation.node === "undefined" && isolation.network === "undefined" && isolation.require === "undefined",
    "The execute tool did not use the shared Profile contracts in isolation: " + JSON.stringify(isolation));
  const repositoryTurn = await send(scenario("Verify private service repositories", `const fields=await ox.user.input({purpose:"Request Git access token",body:"Connect the private fixture repository.",fields:[
  {name:"token",label:"Git access token",kind:"secure",sensitive:true,serviceID:"git:windows-git.example"}]});
let denied=false; try { await ox.repository.connect({purpose:"Check recipient",origin:"https://different.example/fixture.git",token:fields.token}); } catch { denied=true; }
const connected=await ox.repository.connect({purpose:"Connect the pinned fixture",origin:${JSON.stringify(gitOrigin)},commit:${JSON.stringify(fixturePin)},token:fields.token});
const filename="/repositories/"+connected.id+"/snapshot.txt";
const pinned=await ox.fs.read({purpose:"Read pinned snapshot",path:filename});
const repoMatches=await ox.fs.grep({purpose:"Search the repository snapshot",path:filename,pattern:"Pinned fixture",literal:true});
await ox.repository.sync({purpose:"Sync pinned snapshot",repository:connected.id});
const preserved=await ox.fs.read({purpose:"Verify refreshed pin",path:filename});
const destination="/repositories/local/fixture-files/transfer";
await ox.fs.mkdir({purpose:"Make Local repository folder",path:destination,recursive:true});
await ox.fs.copy({purpose:"Copy a pinned repository file",from:filename,to:destination+"/staged.txt"});
const renamed=await ox.fs.move({purpose:"Rename the Local copy",from:destination+"/staged.txt",to:destination+"/pinned.txt"});
const transferred=await ox.fs.read({purpose:"Read the Local copy",path:renamed.path});
const listed=await ox.repository.list({purpose:"List connected repositories"});
const domain=${JSON.stringify(conflictDomain)};
const compared=await ox.repository.conflicts({purpose:"Compare service sources",service:domain,compare:true});
const resolved=await ox.repository.resolve({purpose:"Select the remote source",service:domain,repository:connected.id});
const remote=await ox.service.inspect({purpose:"Inspect the selected source",domain});
await ox.repository.enable({purpose:"Disable the remote service",repository:connected.id,service:domain,enabled:false});
const local=await ox.service.inspect({purpose:"Inspect the available Local source",domain});
await ox.repository.enable({purpose:"Restore the remote service",repository:connected.id,service:domain,enabled:true});
await ox.repository.resolve({purpose:"Restore the Local source",service:domain,repository:"local"});
const exported=await ox.repository.export({purpose:"Export the selected Local service",name:"Repository Fixture Export",services:[domain]});
return {connected,denied,pinned,repoMatches,preserved,transferred,listed,compared,resolved,remote,local,exported};`));
  const gitForm = await eventually(async () => (await next.evaluate<{ id: string; title: string; status?: string }[]>(appCall("requests", { id: repositoryTurn.id })))
    .find(item => !item.status && item.title === "Request Git access token"), "Git credential form");
  await next.evaluate(appCall("respondForm", { id: gitForm.id, fields: { token: gitToken } }));
  for (const purpose of ["Check recipient", "Connect the pinned fixture", "Sync pinned snapshot", "Export the selected Local service"]) {
    const approval = await eventually(async () => {
      const failed = (await next.evaluate<Conversation>(appCall("conversation", { id: repositoryTurn.id }))).messages.find(message => message.role === "tool");
      if (failed) throw new Error(failed.text);
      return (await next.evaluate<{ id: string; detail: string; status?: string }[]>(appCall("requests", { id: repositoryTurn.id })))
        .find(item => !item.status && item.detail === purpose);
    }, purpose + " repository approval");
    await next.evaluate(appCall("respond", { id: approval.id, answer: "Allow" }));
  }
  const repositoryOutcome = await executed(next, repositoryTurn.id, "Private Git service repository workflow", 55000);
  type RepositoryReply = { connected: { id: string; commit: string }; denied: boolean; pinned: string; preserved: string; transferred: string; repoMatches: string;
    listed: { repositories: { id: string }[] }; compared: { comparison: { identical: boolean }; conflicts: { service: string }[] };
    resolved: { selectedRepository: string }; remote: { service: { repository: string } }; local: { service: { repository: string } };
    exported: { exported: boolean; services: string[]; path: string } };
  const reply = repositoryOutcome.json<RepositoryReply>();
  assert(reply.connected.commit === fixturePin && reply.denied && reply.pinned === "Pinned fixture snapshot" && reply.preserved === reply.pinned && reply.transferred === reply.pinned &&
    reply.repoMatches.endsWith("/snapshot.txt:1: Pinned fixture snapshot") &&
    reply.listed.repositories.some(item => item.id === reply.connected.id) && gitAuthorized >= 4 &&
    reply.compared.comparison.identical === false && reply.compared.conflicts[0]?.service === conflictDomain &&
    reply.resolved.selectedRepository === reply.connected.id && reply.remote.service.repository === reply.connected.id &&
    reply.local.service.repository === "Local" && reply.exported.exported === true && reply.exported.services[0] === conflictID &&
    !JSON.stringify(repositoryOutcome.conversation).includes(gitToken), "Private Git workflow failed or disclosed a credential: " + repositoryOutcome.result);
  assert((await readFile(join(snapshot.profile.folder, reply.exported.path))).subarray(0, 4).equals(Buffer.from("504b0304", "hex")),
    "The repository export was unavailable from the conversation’s files");
  await next.evaluate(`document.querySelector('button[aria-label="Settings"]').click()`);
  await clickSheet("Repositories", next);
  await eventually(() => next.evaluate<boolean>(`(() => { const row = document.querySelector(${JSON.stringify(`[data-testid="settings.repository.${reply.connected.id}"]`)}); row?.click(); return !!row; })()`), "Repository row");
  await eventually(() => next.evaluate<boolean>(`document.querySelector("dialog[open],.settings-page,.popover")?.innerText.includes(${JSON.stringify(fixturePin.slice(0, 12))})`),
    "Repository settings show the pinned snapshot");
  await next.setViewport(960, 790);
  await next.screenshot("service-repositories");
  await next.send("Emulation.clearDeviceMetricsOverride");
  await next.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await next.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await next.close();
  const damagedManifest = join(local, "repository.json");
  await writeFile(damagedManifest, "Invalid Local repository fixture");
  const recovering = await launch();
  await eventually(() => recovering.evaluate<boolean>("!!document.querySelector('textarea[aria-label=Message]')"), "Profile with invalid Local repository still opens");
  const remaining = await recovering.evaluate<{ id: string }[]>(appCall("services"));
  assert(remaining.some(item => item.id === "web:openox.ai"), "A Local repository error removed built-in services");
  const reopened = await recovering.evaluate<{ repositories: { id: string; commit?: string }[] }>(appCall("repositoryList"));
  assert(reopened.repositories.some(item => item.id === reply.connected.id && item.commit === fixturePin), "Restart lost the pinned service repository");
  const restored = await recovering.evaluate<{ conversations: { title: string }[] }>(appCall("snapshot"));
  assert(restored.conversations.some(item => item.title === "Verify private service repositories"), "Restart lost the repository conversation");
  assert(await readFile(damagedManifest, "utf8") === "Invalid Local repository fixture", "Recovery modified the invalid source");
  await recovering.close();
  console.log("PASS Windows desktop smoke: ChatGPT browser sign-in and request, typography, onboarding, IPC, CLI Profile access and isolation, Mock execute turns, child conversations, choices and stop, Profile and mounted file management, Canvas, Local service authoring and validation, service package round trip, protected forms, API credential configuration and OAuth, scope and response redaction, MCP OAuth, web fetch and search, live browser and service sign-in, Browser image and PDF exports, event recording and document-start scripts, shared and conditional schedules and approvals, execute sandbox isolation, private service repositories and file transfers, commit pins, source selection, repository export, legacy service migration, Local recovery, streaming Markdown, appearance, and restart");
} catch (error) {
  console.error(output);
  console.error(error);
  throw error;
} finally {
  mcpFixture?.close();
  if (child?.exitCode === null) {
    child.kill();
    await Promise.race([once(child, "exit"), wait(5000)]);
  }
  await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (fixtureGrant) await rm(fixtureGrant, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
