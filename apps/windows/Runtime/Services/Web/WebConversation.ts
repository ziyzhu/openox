import { resolveActionBaseURL } from "@openox/protocol/manifest";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Log } from "../../../Diagnostics/Logging";
import type { WebSession } from "../../../Windows/Shared/contracts";
import type { Repository } from "../Repository/Repository";
import { serviceDestination, supportsSessions, type Permission, type ServiceOrigin, type WebRoute } from "../Service";
import type { FrameActions } from "../ServiceOperations+Frames";
import type { BrowserSession } from "./BrowserSession";
import type { BrowserSessionStore } from "./BrowserSessionStore";
import { ModelServiceContract } from "./ModelServiceContract";
import { serviceSessions, WebAuthenticationError } from "./ServiceAuthentication";
import { WebConversationContract } from "./WebConversationContract";
import { webConversationPageOwner, WebsiteProviderError } from "./WebConversationSupport";

type Fields = Record<string, unknown>;
type State =
  | { kind: "ready" }
  | { kind: "submitting" }
  | { kind: "responding"; submission: string; continuation: boolean }
  | { kind: "idle"; submission: string; continuation: boolean }
  | { kind: "closed" };
type Submission = { nativeID: string; eventDigests: string[]; text: string; terminal: boolean };
type Opening = { owner: WebConversationOwner; service: string; control: AbortController; pageOwner: string };

export type WebConversationOwner = { kind: "conversation"; id: string } | { kind: "canvas"; id: string } | { kind: "client" };

const maximumConversations = 12;
const busyLifetime = 3_600_000;
const idleLifetime = 600_000;
const pruneInterval = 60_000;

export function webConversationOwnerLabel(owner: WebConversationOwner) {
  return owner.kind === "client" ? "client" : `${owner.kind}:${owner.id.slice(0, 8)}`;
}

function sameOwner(left: WebConversationOwner, right: WebConversationOwner) {
  return left.kind === right.kind && (left.kind === "client" || left.id === (right as { id: string }).id);
}

function sortedJSON(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(sortedJSON).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, field]) => JSON.stringify(key) + ":" + sortedJSON(field)).join(",") + "}";
  }
  return JSON.stringify(value);
}

const fieldsOf = (value: unknown): Fields | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;

export class WebConversation {
  private state: State = { kind: "ready" };
  private lastUsed = Date.now();
  private activeSince = Date.now();
  private conversationRef?: string;
  private readonly submissions = new Map<string, Submission>();
  private modelID: unknown;
  private accountID: unknown;
  private options: unknown;
  private readonly navigationGeneration: number;

  private constructor(readonly id: string, readonly owner: WebConversationOwner, readonly origin: ServiceOrigin, private readonly manager: WebConversations,
    private readonly page: BrowserSession, private readonly frameID: string, readonly selectedSession: WebSession | undefined, readonly initialPageURL: string) {
    this.navigationGeneration = page.navigationGeneration;
  }

  private get pageOwner() { return webConversationPageOwner(this.id); }

  static async open(manager: WebConversations, origin: ServiceOrigin, owner: WebConversationOwner, actionID: string, route: WebRoute | undefined,
    approve: Permission, signal: AbortSignal) {
    manager.prune();
    const id = randomUUID();
    const control = new AbortController();
    const opening = { owner, service: origin.view.id, control, pageOwner: webConversationPageOwner(id) };
    manager.opening.set(id, opening);
    try {
      if (manager.conversations.size + manager.opening.size > maximumConversations) throw new WebsiteProviderError("Too many website conversations are open or opening");
      const { manifest } = origin;
      const definition = manifest?.actions.find(action => action.id === actionID);
      if (!manifest || !definition) throw new WebsiteProviderError("The website conversation service is unavailable");
      const active = AbortSignal.any([signal, control.signal]);
      active.throwIfAborted();
      const url = route?.pageUrl ? serviceDestination(route.pageUrl, manifest.domain) : resolveActionBaseURL(definition.baseUrl ?? manifest.baseUrl, {});
      const { pageId, mainFrameId } = await manager.pages.open(opening.pageOwner, url.href, active);
      if (active.aborted || !manager.opening.has(id)) {
        manager.pages.closeScope(opening.pageOwner);
        active.throwIfAborted();
        throw new Error("The website conversation was cancelled");
      }
      const page = manager.pages.requirePage(opening.pageOwner, pageId);
      let selected = route?.session;
      if (supportsSessions(origin) && !selected) {
        const discovered = serviceSessions(await manager.frames.invoke(opening.pageOwner, origin.view.id, "listSessions", {}, mainFrameId, undefined,
          async () => {}, async () => new Set([origin.view.id]), approve, active), manifest.domain);
        selected = discovered[0];
        Log.service.info(`Service.session default domain=${manifest.domain} action=${actionID} available=${discovered.length} selected=${selected !== undefined}`);
      }
      if (definition.requireAuth && !selected) throw new WebAuthenticationError("No logged-in session was selected or discovered. No action was executed.");
      const conversation = new WebConversation(id, owner, origin, manager, page, mainFrameId, selected, url.href);
      manager.conversations.set(id, conversation);
      manager.watch();
      Log.service.info(`WebConversation.open domain=${manifest.domain} source=${origin.repositoryID ?? "unknown"} owner=${webConversationOwnerLabel(owner)} session=${id} page=${page.id.slice(0, 8)}`);
      return conversation;
    } catch (error) {
      manager.pages.closeScope(opening.pageOwner);
      throw error;
    } finally { manager.opening.delete(id); }
  }

  get isBusy() { return this.state.kind === "submitting" || this.state.kind === "responding"; }

  get continuation() { return this.state.kind === "responding" || this.state.kind === "idle" ? this.state.continuation : false; }

  private get latestSubmission() { return this.state.kind === "responding" || this.state.kind === "idle" ? this.state.submission : undefined; }

  isExpired(now = Date.now()) {
    return this.isBusy ? now - this.activeSince > busyLifetime : now - this.lastUsed > idleLifetime;
  }

  get isCurrent() {
    return this.state.kind !== "closed" && !this.isExpired() && this.manager.repository.current(this.origin.view.id) === this.origin &&
      this.page.isOpen && this.page.navigationGeneration === this.navigationGeneration;
  }

  checkPage() {
    if (this.isCurrent) return;
    this.close();
    throw new WebsiteProviderError("Website conversation interrupted or expired; the request was not resubmitted", "network");
  }

  private async invoke(actionID: string, args: Fields, approve: Permission, signal: AbortSignal) {
    signal.throwIfAborted();
    this.checkPage();
    this.lastUsed = Date.now();
    const value = await this.manager.frames.invoke(this.pageOwner, this.origin.view.id, actionID, args, this.frameID, this.selectedSession,
      async () => {}, async () => new Set([this.origin.view.id]), approve, signal, undefined, true);
    this.checkPage();
    return value;
  }

  async call(args: unknown, approve: Permission, signal: AbortSignal) {
    WebConversationContract.validateInput(args, this.origin.manifest!);
    this.checkPage();
    const fields = fieldsOf(args) ?? {};
    switch (fields.operation) {
      case "submit": return this.submit(fields, approve, signal);
      case "read": return this.read(fields, approve, signal);
      case "cancel": return this.cancel(fields, approve, signal);
      default: throw new WebsiteProviderError("Unknown website conversation operation");
    }
  }

  private async submit(args: Fields, approve: Permission, signal: AbortSignal) {
    if (this.isBusy || this.submissions.size >= ModelServiceContract.maximumSubmissions) {
      throw new WebsiteProviderError("Website conversation is busy or its submission limit was reached");
    }
    let fields = { ...args };
    const messages = Array.isArray(fields.messages) ? fields.messages.map(fieldsOf) : [];
    const last = messages.at(-1);
    if (!last || !["user", "tool"].includes(String(last.role)) || typeof last.text !== "string" || last.text.trim() === "") {
      throw new WebsiteProviderError("Website submission requires a final nonempty user or tool message", "unsupportedInput");
    }
    if (typeof fields.conversationRef === "string") {
      const latest = this.latestSubmission;
      if (fields.conversationRef !== this.id || !this.continuation || this.conversationRef === undefined || latest === undefined ||
        this.submissions.get(latest)?.terminal !== true || !isDeepStrictEqual(fields.modelId, this.modelID) ||
        !isDeepStrictEqual(fields.accountId, this.accountID) || !isDeepStrictEqual(fields.options, this.options) ||
        !messages.every(message => ["user", "tool"].includes(String(message?.role)))) {
        throw new WebsiteProviderError("Unknown, unsupported, or stale website conversation reference");
      }
      fields = { ...fields, conversationRef: this.conversationRef };
    } else if (this.submissions.size) throw new WebsiteProviderError("This page already owns a conversation");
    this.state = { kind: "submitting" };
    this.activeSince = Date.now();
    try {
      const output = fieldsOf(await this.invoke(WebConversationContract.actionID, fields, approve, signal));
      const localID = output?.submissionId;
      const reference = output?.conversationRef;
      const canContinue = output?.continuation;
      if (!output || output.operation !== "submit" || typeof localID !== "string" || typeof reference !== "string" || typeof canContinue !== "boolean") {
        throw new WebsiteProviderError("Invalid website submission receipt; submission may have occurred");
      }
      if (this.conversationRef !== undefined && this.conversationRef !== reference) {
        throw new WebsiteProviderError("Website continuation changed conversation identity; submission may have occurred");
      }
      const handle = randomUUID();
      if ([...this.submissions.values()].some(submission => submission.nativeID === localID)) {
        throw new WebsiteProviderError("Website reused a submission identity; submission may have occurred");
      }
      this.submissions.set(handle, { nativeID: localID, eventDigests: [], text: "", terminal: false });
      this.state = { kind: "responding", submission: handle, continuation: canContinue };
      this.conversationRef = reference;
      this.modelID = fields.modelId;
      this.accountID = fields.accountId;
      this.options = fields.options;
      Log.service.info(`WebConversation.submit session=${this.id} submission=${handle} certainty=${output.submission ?? "uncertain"} continuation=${canContinue} turns=${messages.length} files=0`);
      return { ...output, submissionId: handle, conversationRef: this.id };
    } catch (error) {
      this.close("submissionFailedOrUncertain");
      throw error;
    }
  }

  private submissionArguments(args: Fields): [string, Fields] {
    const handle = args.submissionId;
    const submission = typeof handle === "string" ? this.submissions.get(handle) : undefined;
    if (typeof handle !== "string" || !submission) throw new WebsiteProviderError("Unknown website submission");
    return [handle, { ...args, submissionId: submission.nativeID }];
  }

  private async read(args: Fields, approve: Permission, signal: AbortSignal) {
    const [handle, fields] = this.submissionArguments(args);
    const cursor = fields.after;
    if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor > (this.submissions.get(handle)?.eventDigests.length ?? 0)) {
      throw new WebsiteProviderError("Website read cursor skips unobserved events");
    }
    try {
      const output = fieldsOf(await this.invoke(WebConversationContract.actionID, fields, approve, signal));
      const events = output?.events;
      const submission = this.submissions.get(handle);
      if (!output || output.operation !== "read" || output.conversationRef !== this.conversationRef || !Array.isArray(events) ||
        output.nextCursor !== cursor + events.length || events.length > 1000 || !submission || cursor > submission.eventDigests.length ||
        cursor + events.length > 4096) {
        throw new WebsiteProviderError("Invalid website event cursor or conversation identity");
      }
      events.forEach((event, index) => {
        const digest = createHash("sha256").update(sortedJSON(event)).digest("hex");
        const position = cursor + index;
        if (position < submission.eventDigests.length) {
          if (digest !== submission.eventDigests[position]) throw new WebsiteProviderError("Website revised a previously read event");
          return;
        }
        if (submission.terminal) throw new WebsiteProviderError("Website emitted events after completion");
        const item = fieldsOf(event);
        switch (item?.type) {
          case "text": {
            const text = item.text;
            if (typeof text !== "string" || !text.startsWith(submission.text) || Buffer.byteLength(text) > ModelServiceContract.maximumResponseBytes) {
              throw new WebsiteProviderError("Website revised published text or exceeded the response limit");
            }
            submission.text = text;
            break;
          }
          case "completed":
          case "failed":
            submission.terminal = true;
            break;
          default: throw new WebsiteProviderError("Unknown website event");
        }
        submission.eventDigests.push(digest);
      });
      const retainedBytes = [...this.submissions].filter(([key]) => key !== handle).reduce((total, [, item]) => total + Buffer.byteLength(item.text), 0);
      if (retainedBytes + Buffer.byteLength(submission.text) > ModelServiceContract.maximumRetainedResponseBytes) {
        throw new WebsiteProviderError("Website response history exceeded the retained size limit");
      }
      if (submission.terminal && handle === this.latestSubmission) {
        this.state = { kind: "idle", submission: handle, continuation: this.continuation && fieldsOf(events.at(-1))?.type !== "failed" };
      }
      Log.service.debug(`WebConversation.read session=${this.id} submission=${handle} after=${cursor} events=${events.length} terminal=${submission.terminal} bytes=${Buffer.byteLength(submission.text)}`);
      return { ...output, conversationRef: this.id };
    } catch (error) {
      this.close("readFailed");
      throw error;
    }
  }

  private async cancel(args: Fields, approve: Permission, signal: AbortSignal) {
    const [handle, fields] = this.submissionArguments(args);
    const value = await this.invoke(WebConversationContract.actionID, fields, approve, signal);
    const output = fieldsOf(value);
    if (output?.operation !== "cancel") throw new WebsiteProviderError("Invalid website cancellation receipt");
    if (output.status === "cancelled" && handle === this.latestSubmission) this.state = { kind: "idle", submission: handle, continuation: false };
    Log.service.info(`WebConversation.cancel session=${this.id} submission=${handle} status=${output.status ?? "unknown"}`);
    return value;
  }

  ownsSubmission(handle: string) { return this.submissions.has(handle); }

  close(reason = "released") {
    if (this.state.kind === "closed") return;
    const wasBusy = this.isBusy;
    this.state = { kind: "closed" };
    this.manager.conversations.delete(this.id);
    this.submissions.clear();
    this.manager.pages.closeScope(this.pageOwner);
    Log.service.info(`WebConversation.close domain=${this.origin.manifest?.domain} owner=${webConversationOwnerLabel(this.owner)} session=${this.id} busy=${wasBusy} reason=${reason}`);
  }
}

export class WebConversations {
  readonly conversations = new Map<string, WebConversation>();
  readonly opening = new Map<string, Opening>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(readonly repository: Repository, readonly pages: BrowserSessionStore, readonly frames: FrameActions) {}

  watch() {
    this.timer ??= setInterval(() => {
      this.prune();
      if (this.conversations.size) return;
      clearInterval(this.timer);
      this.timer = undefined;
    }, pruneInterval);
  }

  prune(now = Date.now()) {
    const expired = [...this.conversations.values()].filter(conversation => !conversation.isCurrent || conversation.isExpired(now));
    expired.forEach(conversation => conversation.close(conversation.isExpired(now) ? "expired" : "pageChanged"));
  }

  close({ owner, service, retained }: { owner?: WebConversationOwner; service?: string; retained?: ReadonlySet<string> }) {
    const matches = (candidate: { owner: WebConversationOwner }, id: string) =>
      (!owner || sameOwner(candidate.owner, owner)) && (!service || id === service) && !retained?.has(id);
    [...this.conversations.values()].filter(conversation => matches(conversation, conversation.origin.view.id)).forEach(conversation => conversation.close());
    for (const [id, opening] of [...this.opening]) {
      if (!matches(opening, opening.service)) continue;
      this.opening.delete(id);
      opening.control.abort();
      this.pages.closeScope(opening.pageOwner);
    }
  }

  async invoke(origin: ServiceOrigin, args: unknown, owner: WebConversationOwner, route: WebRoute | undefined, approve: Permission, signal: AbortSignal) {
    WebConversationContract.validateInput(args, origin.manifest!);
    this.prune();
    const fields = fieldsOf(args) ?? {};
    const isNew = fields.operation === "submit" && fields.conversationRef === null;
    let conversation: WebConversation | undefined;
    if (isNew) conversation = await WebConversation.open(this, origin, owner, WebConversationContract.actionID, route, approve, signal);
    else {
      const reference = typeof fields.conversationRef === "string" ? fields.conversationRef : undefined;
      const submission = typeof fields.submissionId === "string" ? fields.submissionId : undefined;
      conversation = [...this.conversations.values()].find(candidate => sameOwner(candidate.owner, owner) && candidate.origin.view.id === origin.view.id &&
        (reference === candidate.id || submission !== undefined && candidate.ownsSubmission(submission)));
      if (!conversation) throw new WebsiteProviderError("Website conversation reference expired or belongs to another caller");
      if (route?.session && !isDeepStrictEqual(route.session, conversation.selectedSession) || route?.pageUrl && route.pageUrl !== conversation.initialPageURL) {
        throw new WebsiteProviderError("Website conversation routing cannot switch accounts or targets; start a new conversation", "unsupportedInput");
      }
    }
    try { return await conversation.call(args, approve, signal); }
    catch (error) {
      if (isNew) conversation.close();
      throw error;
    }
  }
}
