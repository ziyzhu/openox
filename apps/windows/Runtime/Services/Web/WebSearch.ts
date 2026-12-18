import { validateAgainstSchema, type Action, type JSONSchema } from "@openox/protocol/manifest";
import webContracts from "../../../../../packages/agent/src/functions/web/contracts.json" with { type: "json" };
import type { Services } from "../ServiceManager";
import type { WebSession } from "../../../Windows/Shared/contracts";
import { mergeSearchResults, type SearchPage } from "./WebSearchMerge";
import { OxFunctionError } from "../../VM/OxFunctionError";
import { Log, errorText } from "../../../Diagnostics/Logging";

export type WebSearchInput = { purpose: string; query: string; domains?: string[]; limit?: number; cursors?: Record<string, string>; sessions?: Record<string, WebSession> };
type Approve = (signal: AbortSignal, title: string, detail: string, args?: unknown, always?: boolean) => Promise<"always" | void>;
const defaultDomains = ["duckduckgo.com", "google.com", "reddit.com", "x.com", "en.wikipedia.org"];
const searchContracts = webContracts["ox.web.search"];

const slowDomainGraceSeconds = 4;
const domainPattern = /^[a-z0-9.-]+$/;
const sessionSchema: JSONSchema = { type: "object", properties: { id: { type: "string", minLength: 1 }, label: { type: "string", minLength: 1 }, url: { type: "string", minLength: 1 } },
  required: ["id", "label", "url"], additionalProperties: false };
const userStops = new Set(["cancelled", "permission_denied", "handoff_incomplete"]);

function failure(code: string, message: string) {
  return new OxFunctionError(code, message, "Inspect the service search contract before retrying.");
}

function schemaObject(value: unknown): JSONSchema {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JSONSchema : {};
}

function resolveSchema(schema: unknown, definitions: Record<string, JSONSchema>, depth = 0): JSONSchema {
  const value = schemaObject(schema);
  if (!value.$ref) return value;
  const reference = typeof value.$ref === "string" && value.$ref.startsWith("#/$defs/") ? value.$ref.slice(8) : "";
  if (depth > 12 || !Object.hasOwn(definitions, reference)) throw failure("invalid_contract", "The search action has an invalid schema reference.");
  return resolveSchema(definitions[reference], definitions, depth + 1);
}

export function searchLimit(action: Action, defs: Record<string, JSONSchema>) {
  const input = resolveSchema(action.inputSchema, defs);
  const output = resolveSchema(action.outputSchema, defs);
  const properties = schemaObject(input.properties);
  const fields = schemaObject(output.properties);
  const max = schemaObject(properties.limit).maximum;
  const types = (field: unknown, expected: string[]) => {
    const type = resolveSchema(field, defs).type;
    const actual = Array.isArray(type) ? type : [type];
    return actual.length === expected.length && expected.every(value => actual.includes(value));
  };
  const items = resolveSchema(fields.items, defs);
  const item = resolveSchema(items.items, defs);
  const itemFields = schemaObject(item.properties);
  const coverage = resolveSchema(fields.coverage, defs).enum;
  if (action.requireApproval === true || input.type !== "object" || input.additionalProperties !== false ||
    !Array.isArray(input.required) || input.required.length !== 1 || input.required[0] !== "query" ||
    Object.keys(properties).some(key => !["query", "limit", "cursor"].includes(key)) || !types(properties.query, ["string"]) || !types(properties.limit, ["integer"]) ||
    !types(properties.cursor, ["string"]) || typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 50 ||
    output.type !== "object" || output.additionalProperties !== false || !Array.isArray(output.required) ||
    !["items", "nextCursor", "scope", "coverage"].every(key => (output.required as unknown[]).includes(key)) ||
    !types(fields.items, ["array"]) || !types(fields.nextCursor, ["string", "null"]) || !types(fields.scope, ["string"]) ||
    !types(fields.coverage, ["string"]) || !Array.isArray(coverage) || !["complete", "partial", "unknown"].every(value => coverage.includes(value)) ||
    item.type !== "object" || item.additionalProperties !== false || !Array.isArray(item.required) ||
    !["title", "url", "snippet"].every(key => (item.required as unknown[]).includes(key)) || !types(itemFields.title, ["string"]) ||
    !types(itemFields.url, ["string", "null"]) || !types(itemFields.snippet, ["string", "null"])) {
    throw failure("invalid_contract", "This service’s search action does not implement the standard read-only search contract.");
  }
  return max;
}

async function searchPage(services: Services, input: WebSearchInput, domain: string, attach: (service: string) => Promise<void>, approve: Approve, signal: AbortSignal): Promise<SearchPage> {
  const service = "web:" + domain;
  const origin = services.list().some(item => item.id === service) ? services.get(service) : undefined;
  if (origin?.view.kind !== "web") {
    throw failure("search_unsupported", `${domain} has no available web service. Use Evolve to build and verify its standard search action, then retry this domain.`);
  }
  await attach(service);
  signal.throwIfAborted();
  if (!origin.manifest) throw failure("operation_failed", `${service} capabilities are unavailable.`);
  const action = origin.manifest.actions.find(item => item.id === "search");
  if (!action) throw failure("search_unsupported", `${domain} does not expose standard search. Use Evolve to extend and verify its search action, then retry this domain.`);
  const defs = { ...origin.manifest.$defs, ...schemaObject(action.inputSchema.$defs), ...schemaObject(action.outputSchema.$defs) } as Record<string, JSONSchema>;
  const limit = Math.min(input.limit ?? 10, searchLimit(action, defs));
  const cursor = input.cursors && Object.hasOwn(input.cursors, domain) ? input.cursors[domain] : undefined;
  const session = input.sessions && Object.hasOwn(input.sessions, domain) ? input.sessions[domain] : undefined;
  const args = { query: input.query, limit, ...(cursor ? { cursor } : {}) };
  const reply = await services.call(service, "search", args, (title, detail, payload, _signal, always) => approve(signal, title, detail, payload, always), signal, { session });
  const page = { ...schemaObject(reply), service } as SearchPage;
  const validation = validateAgainstSchema(searchContracts.outputSchema.properties.results.items, page);
  if (!validation.ok || page.items.length > limit || page.nextCursor !== null && page.coverage !== "partial") {
    throw failure("invalid_output", `Search returned invalid results, too many items, or inconsistent coverage: ${validation.ok ? "" : validation.errors.join(" ")}`);
  }
  if (cursor && cursor === page.nextCursor) throw failure("invalid_output", "Search cursor did not advance.");
  if (Buffer.byteLength(JSON.stringify(page)) > 1_000_000) throw failure("resource_limit", "Search page exceeds the bounded response size.");
  return page;
}

function validated(input: WebSearchInput) {
  const domains = input.domains?.length ? input.domains : defaultDomains;
  if (!input.query?.trim()) throw failure("invalid_argument", "Search query must not be blank.");
  if (domains.length < 1 || domains.length > 6 || new Set(domains).size !== domains.length || !domains.every(domain => domainPattern.test(domain))) {
    throw failure("invalid_argument", "Use one to six unique bare domains.");
  }
  for (const [field, values] of [["cursors", input.cursors], ["sessions", input.sessions]] as const) {
    if (!values) continue;
    if (Object.keys(values).some(key => !domains.includes(key))) throw failure("invalid_argument", `${field} contains an unselected domain.`);
    const schema = field === "sessions" ? sessionSchema : { type: "string", minLength: 1 };
    for (const value of Object.values(values)) {
      const result = validateAgainstSchema(schema, value);
      if (!result.ok) throw failure("invalid_argument", `${field}: ${result.errors.join(" ")}`);
    }
  }
  return domains;
}

type SearchFailure = { service: string; code: string; message: string; recovery: string };
type Outcome = { page: SearchPage } | { failure: OxFunctionError } | { pending: true };

type SearchResult = { query: string; results: SearchPage[]; errors: SearchFailure[]; mergedResults: ReturnType<typeof mergeSearchResults> };

export async function searchWeb(services: Services, input: WebSearchInput, attach: (service: string, signal: AbortSignal) => Promise<void>, approve: Approve, parent?: AbortSignal): Promise<SearchResult> {
  const domains = validated(input);
  const lifetime = new AbortController();
  const signal = parent ? AbortSignal.any([parent, lifetime.signal]) : lifetime.signal;
  let attaching: Promise<unknown> = Promise.resolve();
  const attachService = (service: string) => {
    const task = attaching.then(() => { signal.throwIfAborted(); return attach(service, signal); });
    attaching = task.catch(() => {});
    return task;
  };
  const outcomes: Outcome[] = domains.map(() => ({ pending: true }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      let remaining = domains.length;
      const settle = (index: number, outcome: Outcome) => {
        if (!("pending" in outcomes[index]!)) return;
        outcomes[index] = outcome;
        remaining -= 1;
        if (remaining === 0) resolve();
        else if ("page" in outcome && timer === undefined) timer = setTimeout(resolve, slowDomainGraceSeconds * 1000);
      };
      domains.forEach((domain, index) => {
        searchPage(services, input, domain, attachService, approve, signal).then(page => settle(index, { page }), error => {
          if (lifetime.signal.aborted && !parent?.aborted) return;
          const failure = OxFunctionError.from(error);
          if (userStops.has(failure.code) || parent?.aborted) { reject(error); return; }
          Log.session.warning(`bridge.web.search service=web:${domain} code=${failure.code} error=${errorText(error)}`);
          settle(index, { failure });
        });
      });
      parent?.addEventListener("abort", () => reject(parent.reason), { once: true });
    });
  } finally { clearTimeout(timer); lifetime.abort(); }
  const results: SearchPage[] = [];
  const errors: SearchFailure[] = [];
  outcomes.forEach((outcome, index) => {
    const service = "web:" + domains[index];
    if ("page" in outcome) results.push(outcome.page);
    else if ("failure" in outcome) errors.push({ service, ...outcome.failure.value });
    else {
      Log.session.warning(`bridge.web.search service=${service} code=timed_out graceSeconds=${slowDomainGraceSeconds}`);
      errors.push({ service, code: "timed_out", message: `Search did not finish within ${slowDomainGraceSeconds} seconds after the first domain returned.`,
        recovery: "Search this domain alone if its results are needed." });
    }
  });
  const blockedEngines = new Set(["google.com", "www.google.com", "bing.com", "www.bing.com"]);
  if (!results.length && !input.cursors && !input.sessions && !parent?.aborted && domains.every(domain => blockedEngines.has(domain))) {
    const fallback = ["duckduckgo.com", "search.brave.com"].filter(domain => !domains.includes(domain));
    Log.session.info(`bridge.web.search fallback from=${domains.join(",")} to=${fallback.join(",")}`);
    const retry = await searchWeb(services, { ...input, domains: fallback }, attach, approve, parent).catch(error => {
      if (userStops.has(OxFunctionError.from(error).code) || parent?.aborted) throw error;
      return undefined;
    });
    if (retry) return { ...retry, errors: [...errors, ...retry.errors] };
  }
  if (!results.length) {
    throw new OxFunctionError("all_searches_failed", errors.map(error => `${error.service}: ${error.code}: ${error.message}`).join("; "),
      `${errors.map(error => `${error.service}: ${error.recovery}`).join("; ")} Do not substitute domains or report that no matches exist.`);
  }
  return { query: input.query, results, errors, mergedResults: mergeSearchResults(results) };
}

