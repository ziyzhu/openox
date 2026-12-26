import { renderToolSignature } from "@earendil-works/pi-codemode/declarations";
import fsContracts from "../functions/fs/contracts.json";
import serviceContracts from "../functions/service/contracts.json";
import webContracts from "../functions/web/contracts.json";
import { standardServiceActions } from "../functions/service/standard-actions";

const fetchOutput = webContracts["ox.web.fetch"].outputSchema;
const { additionalProperties: feedValue, ...feedFields } = fetchOutput.properties.feed;

const commonContracts = {
  "ox.fs.write": fsContracts["ox.fs.write"],
  "ox.web.search": webContracts["ox.web.search"],
  "ox.web.fetch": {
    ...webContracts["ox.web.fetch"],
    outputSchema: {
      ...fetchOutput,
      properties: {
        ...fetchOutput.properties,
        feed: { allOf: [feedFields, { type: "object", additionalProperties: feedValue }] },
      },
    },
  },
  "ox.web.browser.newPage": webContracts["ox.web.browser.newPage"],
  "ox.web.browser.frames": webContracts["ox.web.browser.frames"],
  "ox.web.browser.goto": webContracts["ox.web.browser.goto"],
  "ox.web.browser.evaluate": webContracts["ox.web.browser.evaluate"],
  "ox.web.browser.snapshot": webContracts["ox.web.browser.snapshot"],
  "ox.web.browser.showPage": webContracts["ox.web.browser.showPage"],
  "ox.web.browser.close": webContracts["ox.web.browser.close"],
  "ox.service.inspect": serviceContracts["ox.service.inspect"],
  "ox.service.invoke": serviceContracts["ox.service.invoke"],
};

const commonDeclarations = (available?: string[]) => ["fs", "web", "web.browser", "service"].flatMap(namespace => {
  const functions = Object.entries(commonContracts).filter(([name]) => name.slice(0, name.lastIndexOf(".")) === `ox.${namespace}` && (!available || available.includes(name)))
    .map(([name, contract]) => {
      const description = contract.description.replace(/: `await [^`]+`/g, "").replace(/`await (ox\.[\w.]+)\([^`]*\)`/g, "`$1`").replace(/`(ox\.[\w.]+)\([^`]*\)`/g, "`$1`").replaceAll("*/", "*\\/");
      const signature = renderToolSignature({ ...contract, name: name.split(".").at(-1)! });
      return `  /** ${description} */\n  function ${signature}`;
    }).join("\n");
  return functions ? [`declare namespace ox.${namespace} {\n${functions}\n}`] : [];
}).join("\n\n");

const standardActionDeclarations = Object.entries(standardServiceActions).map(([kind, actions]) =>
  `type ${kind}StandardActions = {\n` + actions.map(action => `  /** ${action.description} */\n  ${renderToolSignature({ ...action, name: action.id })}`).join("\n") + "\n};"
).join("\n\n");

export const countWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const countWord = (value: number) => countWords[value] ?? String(value);
export interface ExecuteGuidanceInput {
  catalog: string; timeoutSeconds?: number; maxOutputTokens: number;
  maxFetches?: number; maxTransientAttachments?: number; canCancelLoops?: boolean; canRunInBackground?: boolean; functions?: string[];
}

export function executeGuidance(input: ExecuteGuidanceInput) {
  if (typeof input?.catalog !== "string" || ![input.timeoutSeconds ?? 1, input.maxOutputTokens].every(value => Number.isSafeInteger(value) && value > 0)
    || ![input.maxFetches ?? 8, input.maxTransientAttachments ?? 4].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid execution guidance facts");
  if (input.functions !== undefined && !(Array.isArray(input.functions) && input.functions.every(name => typeof name === "string"))) throw new Error("Invalid execution guidance functions");
  const has = (name: string) => !input.functions || input.functions.includes(name);
  return [
    "Run JavaScript as an async function body. Top-level await and return work. Emit text with console.log or return. Use await image(block) to send a Base64 image block or an image data URL to the model, not the conversation UI; it does not save a file or fetch remote URLs. Images share the transient attachment limits. Do not print Base64. Use only exposed capabilities; no shell, Node, or direct filesystem access.",
    input.catalog,
    `The catalog contains summaries, not full contracts. Use the declarations below immediately; executions are JavaScript, not TypeScript.${has("searchTools") ? " Find functions by task with await searchTools(query, { limit?, namespace? }); it returns up to eight ranked { name, description } summaries by default and does not invoke or attach anything. When the catalog shows a function's input keys, call it directly with those keys and read .help() only if the call fails or you need its exact output shape. Before calling an unfamiliar function whose input is not shown, print its full contract with its synchronous .help() (for example, ox.fs.grep.help()). Batch needed contracts with independent work in the same execution." : " Before using other unfamiliar functions, print their synchronous .help(), batching needed contracts with independent work in the same execution."} Reuse contracts already supplied here or by ox.service.inspect. Operational calls require a short purpose; help and ox.provider.schema() do not. Use ox.fs for files.`,
    "Common built-in functions:\n```ts\n" + commonDeclarations(input.functions) + "\n```",
    ...(has("ox.service.invoke") ? ["Call standard service actions through ox.service.invoke, not as ox methods. Their full contracts follow; no further schema discovery is needed. Establish optional website action availability from inspect standardActions or existing evidence. Other service types always expose their two standard actions, including before MCP discovery succeeds. Inspect returns paginated non-standard contracts. Invocation automatically attaches its service when needed, including standard setup actions, under normal attachment policy. Inspection does not attach services. Attachment does not grant permissions or authentication. Do not assume optional support, preflight every action, or replay writes after setup.",
    "Standard action contracts:\n```ts\n" + standardActionDeclarations + "\n```"] : []),
    ...(has("ox.web.browser.showPage") ? ["When a website needs sign-in, explain it and run the authenticate skill's helper with ox.skill.run({ purpose, name: \"authenticate\", script: \"sign-in.js\", args: { domain, pageId? } }); it reuses saved logins, hands the page to the user only when needed, and returns verified sessions. Read skills/authenticate/SKILL.md for account choice, failures, and account creation, and skills/checkout/SKILL.md for transaction review and payment. Other human-verification handoffs follow Evolve's web-handoffs reference. For an observed human-verification challenge, present the exact live page with ox.web.browser.showPage even if it appears blank or usable controls cannot be verified; explain the blocker and disclose the display uncertainty. Also present the exact page when the user asks to see it. After showPage returns completed, immediately discover fresh frames on the same pageId and inspect the current document before replying or ending the turn; replace the pre-handoff blocker assessment with fresh evidence and continue the original task when unblocked. Do not require another user message to resume. Never bypass human-verification challenges or request their answers or tokens."] : []),
    `Batch independent reads with Promise.allSettled and chain predictable dependent steps, stopping on failure. Filter large results before printing; return to the model only when evidence requires a decision. Separate execute calls in one response run concurrently, so serialize writes and approval-dependent calls within one execution or across responses. Await needed calls; pending calls are cancelled at script exit. Effects are not rolled back on failure. Preserve error code, message, and recovery with console.error(error) or return; verify uncertain effects before retrying writes.`,
    `Each execution is self-contained; never store continuation state on globalThis. Return concise progress or persist it through an authorized file. Use bounded loops. ${input.timeoutSeconds === undefined ? "Foreground executions have no time limit: one that never settles keeps the conversation busy until the user stops it, so bound every wait and poll." : `The active execution limit is ${input.timeoutSeconds} seconds.`} ${input.canCancelLoops ? "The runtime supports interrupting JavaScript loops." : "Cancellation does not forcibly stop an infinite JavaScript loop."}`,
    ...(input.canRunInBackground !== false ? ["Pass schedule to run a script in the background instead of waiting; the call returns a job ID right away and the conversation moves on. A duration (\"0s\", \"10m\", \"2h\") or an ISO time with offset (\"2026-12-15T09:00-08:00\") runs once, at most seven days ahead; a 5-field cron (\"*/15 * * * *\") repeats in the device's local time for up to 30 days. Each run starts in a fresh sandbox with no access to this execution's variables, runs for at most 30 minutes including setTimeout and setInterval waits, and has the same functions as this execution; keep state between runs in files. An approval, choice, form, or handoff prompts the user and the run waits on that call, so schedule unattended work only with actions the user need not answer. Its calls are not shown in the conversation and it cannot send images to the model. A run that returns nothing and logs nothing stays quiet; otherwise its output or error arrives once in a later turn, after messages the user sent first, where you can use every tool. Do not wait or poll for it. Tell the user only what matters, or end that turn without text when nothing needs attention. Ox must be open for runs to start; a run interrupted midway is reported, not repeated, and a missed cron time runs once when Ox reopens. The user can see and cancel background runs from the Executions chip. Background runs are unavailable in temporary conversations."] : []),
    `${input.timeoutSeconds === undefined ? "" : "Service actions and user handoffs do not consume active execution time. "}Each execution may fetch at most ${countWord(input.maxFetches ?? 8)} public resources and add at most ${countWord(input.maxTransientAttachments ?? 4)} transient attachments; presented files do not count toward that attachment limit.`,
    `Combined console and return output is limited to about ${input.maxOutputTokens} tokens; longer output keeps its start and end and omits the middle. Results start with Script completed or Script failed and the wall time, then the return value, console lines in a <console_output> block, and any Script error. A clipped preview is incomplete. Full output is saved in a read-only conversation-local /tmp file until the conversation unloads or newer output needs space; read it with offset/limit or search it with ox.fs.grep. File pagination is a separate limit.`,
  ].join("\n\n");
}
