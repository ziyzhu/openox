import { Type } from "typebox";
import { guidance } from "../../../../../packages/agent/src/functions/web/guidance";
import { eventNames } from "./BrowserEventLog";

const purpose = Type.String({ minLength: 1, maxLength: 80, description: "Short description shown to the user." });
const pageId = Type.String({ minLength: 1, maxLength: 100, description: "Explicit owned page ID from newPage or pages." });
const frameId = Type.String({ minLength: 1, maxLength: 100, description: "Explicit live document ID from newPage or frames." });
const url = Type.String({ minLength: 1, maxLength: 8192 });
const nullableString = Type.Union([Type.String(), Type.Null()]);
const page = Type.Object({ purpose, pageId }, { additionalProperties: false });
const status = Type.Object({ status: Type.Union([Type.Literal("completed"), Type.Literal("cancelled")]) }, { additionalProperties: false });
const frame = Type.Object({ id: Type.String(), parentId: nullableString, origin: Type.String(), isMainFrame: Type.Boolean(),
  serviceID: nullableString, attached: Type.Boolean() }, { additionalProperties: false });
const navigation = Type.Object({ navigated: Type.Boolean(), url: nullableString }, { additionalProperties: false });
const landed = Type.Object({ url: nullableString }, { additionalProperties: false });
const exportOptions = Type.Object({ purpose, pageId, filename: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })) }, { additionalProperties: false });
const exportResult = { url: nullableString, bytes: Type.Integer({ minimum: 1 }), attached: Type.Boolean(), file: nullableString };
const eventName = Type.Union(eventNames.map(name => Type.Literal(name)));
const browserEvent = Type.Object({ id: Type.String(), event: eventName, timestamp: Type.Number() }, { additionalProperties: true });
const bodyCoverage = Type.Object({ status: Type.Union([Type.Literal("unavailable"), Type.Literal("invalid_json"), Type.Literal("json")]),
  shapeTruncated: Type.Boolean(), bodyCompleteness: Type.Literal("unknown") }, { additionalProperties: false });

export const browserFunctions = {
  newPage: {
    description: "Open an explicit conversation-owned public HTTPS page. At most eight pages can be open in a Profile. At capacity this reclaims the least recently active idle page. Recording starts with the first load. Network bodies default to omit. Use embed for bounded, redacted request and response bodies.",
    input: Type.Object({ purpose, url, networkContent: Type.Optional(Type.Union([Type.Literal("omit"), Type.Literal("embed")])) }, { additionalProperties: false }),
    output: Type.Object({ pageId, mainFrameId: frameId }, { additionalProperties: false }),
  },
  pages: {
    description: "List live pages in the active Profile, oldest lastActiveAt first. Only owned pages expose their full URL and title and accept page operations.",
    input: Type.Object({ purpose }, { additionalProperties: false }),
    output: Type.Object({ pages: Type.Array(Type.Object({ pageId, url: nullableString, title: Type.String(), isLoading: Type.Boolean(),
      busy: Type.Boolean(), owned: Type.Boolean(), lastActiveAt: Type.String() }, { additionalProperties: false })), limit: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  },
  frames: {
    description: "List fresh document targets of an explicit owned page, including the main document. A replaced document invalidates its frameId.",
    input: page,
    output: Type.Object({ frames: Type.Array(frame, { maxItems: 65 }), framesTruncated: Type.Boolean() }, { additionalProperties: false }),
  },
  close: {
    description: "Close an explicit idle conversation-owned page. Busy pages and pages awaiting user interaction cannot be closed.",
    input: page,
    output: Type.Object({ closed: Type.Boolean() }, { additionalProperties: false }),
  },
  goto: {
    description: guidance["ox.web.browser.goto"]!,
    input: Type.Object({ purpose, pageId, url }, { additionalProperties: false }),
    output: Type.Object({ url: Type.String() }, { additionalProperties: false }),
  },
  reload: {
    description: "Reload the live page, optionally bypassing the browser cache.",
    input: Type.Object({ purpose, pageId, fromOrigin: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
    output: landed,
  },
  goBack: { description: "Navigate an explicit page to the previous item in its history.", input: page, output: navigation },
  goForward: { description: "Navigate an explicit page to the next item in its history.", input: page, output: navigation },
  snapshot: {
    description: "Observe a bounded read-only snapshot of an explicit frame document without returning input values. Optionally scope with a CSS selector. Site authorization is required. Stale targets fail without fallback.",
    input: Type.Object({ purpose, frameId, selector: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })) }, { additionalProperties: false }),
    output: Type.Object({ pageID: pageId, navigationGeneration: Type.Integer({ minimum: 0 }), url: nullableString, title: Type.String(),
      estimatedProgress: Type.Number({ minimum: 0, maximum: 1 }), isLoading: Type.Boolean(), hasOnlySecureContent: Type.Boolean(),
      isBlockedByScreenTime: Type.Boolean(), fullscreenState: Type.Union([Type.Literal("enteringFullscreen"), Type.Literal("exitingFullscreen"),
        Type.Literal("inFullscreen"), Type.Literal("notInFullscreen"), Type.Literal("unknown")]), frameId: Type.Union([frameId, Type.Null()]),
      frames: Type.Array(frame, { maxItems: 65 }), framesTruncated: Type.Boolean(), document: Type.Object({ scope: nullableString, scopeFound: Type.Boolean(),
        readyState: Type.String(), busy: Type.Boolean(), headings: Type.Array(Type.String()), dialogs: Type.Array(Type.Object({ label: Type.String() })),
        messages: Type.Array(Type.String()), controls: Type.Array(Type.Object({ id: nullableString, name: nullableString, role: Type.String(),
          label: Type.String(), type: Type.String(), disabled: Type.Boolean(), required: Type.Boolean(), invalid: Type.Boolean(),
          checked: Type.Optional(Type.Boolean()), expanded: Type.Optional(Type.Boolean()), selected: Type.Optional(Type.Boolean()), hasValue: Type.Optional(Type.Boolean()) })),
        embeddedFrames: Type.Array(Type.Object({ id: nullableString, name: nullableString, title: Type.String(), origin: nullableString })),
        truncated: Type.Boolean(), coverage: Type.String() }, { additionalProperties: false }) }, { additionalProperties: false }),
  },
  evaluate: {
    description: guidance["ox.web.browser.evaluate"]!,
    input: Type.Object({ purpose, frameId, script: Type.String({ minLength: 1, maxLength: 100000 }) }, { additionalProperties: false }),
    output: Type.Unknown(),
  },
  pdf: {
    description: "Export the rendered page as a PDF attachment or a named Profile file. File names are basenames and are optional.",
    input: exportOptions,
    output: Type.Object({ ...exportResult, contentType: Type.Literal("application/pdf"), pages: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  },
  screenshot: {
    description: "Capture the rendered page as an image attachment or a named Profile file. Large pages are downsampled.",
    input: exportOptions,
    output: Type.Object({ ...exportResult, contentType: Type.Union([Type.Literal("image/png"), Type.Literal("image/jpeg")]),
      width: Type.Integer({ minimum: 1 }), height: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  },
  waitForURL: {
    description: "Wait until an explicit page finishes a navigation. With url, resolve once the finished page URL matches it, including immediately; * matches any characters. Without url, wait for the next finished navigation.",
    input: Type.Object({ purpose, pageId, url: Type.Optional(url), timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 120000 })) }, { additionalProperties: false }),
    output: landed,
  },
  showPage: {
    description: "Present the exact live page and await Done or Cancel. On Done, list its frames again and inspect current state. Completion acknowledges user interaction. Authentication or any other task outcome must be verified on the live page.",
    input: page,
    output: status,
  },
  addInitScript: {
    description: "Install or replace a document-start script for the listed domains and their subdomains, then reload this page. Starting user interaction clears the script.",
    input: Type.Object({ purpose, pageId, script: Type.String({ minLength: 1, maxLength: 100000 }),
      domains: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 50 }) }, { additionalProperties: false }),
    output: landed,
  },
  events: {
    description: "Read an explicit page’s recorded events in order. Pass nextCursor as after for incremental reads. The buffer keeps up to 500 events. Gap reports evicted unread events. Denied sites are omitted and counted in withheld. Use readEventBody for bodies.",
    input: Type.Object({ purpose, pageId, event: Type.Optional(eventName), after: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }, { additionalProperties: false }),
    output: Type.Object({ events: Type.Array(browserEvent), nextCursor: Type.String(), hasMore: Type.Boolean(), gap: Type.Boolean(),
      evicted: Type.Integer({ minimum: 0 }), dropped: Type.Integer({ minimum: 0 }), withheld: Type.Optional(Type.Integer({ minimum: 1 })),
      recording: Type.Boolean(), coverage: Type.String() }, { additionalProperties: false }),
  },
  waitForEvent: {
    description: "Wait for an explicit page’s next matching event. Only events recorded after the wait starts can resolve it.",
    input: Type.Object({ purpose, pageId, event: eventName, timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 120000 })) }, { additionalProperties: false }),
    output: browserEvent,
  },
  readEventBody: {
    description: "Read bounded, redacted request or response bodies of one retained event recorded with networkContent embed. Raw is the default. Shape returns JSON structure without scalar values. Body completeness is unknown.",
    input: Type.Object({ purpose, pageId, id: Type.String({ minLength: 1, maxLength: 100 }),
      mode: Type.Optional(Type.Union([Type.Literal("raw"), Type.Literal("shape")])) }, { additionalProperties: false }),
    output: Type.Object({ id: Type.String(), requestBody: Type.Optional(nullableString), responseBody: Type.Optional(nullableString),
      requestShape: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])),
      responseShape: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])),
      bodyCoverage: Type.Optional(Type.Object({ request: bodyCoverage, response: bodyCoverage })) }, { additionalProperties: false }),
  },
};
export type BrowserFunction = keyof typeof browserFunctions;
