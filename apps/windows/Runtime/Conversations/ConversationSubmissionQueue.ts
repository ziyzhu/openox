import { randomUUID } from "node:crypto";
import type { QueuedMessage } from "../../Windows/Shared/contracts";
import { Log } from "../../Diagnostics/Logging";
import type { RunResult } from "./ConversationManager";

export type QueuedSubmission = { id: string; message: Omit<QueuedMessage, "id">; start: () => Promise<RunResult>; outcome: PromiseWithResolvers<RunResult> };

const cancelled: RunResult = { receipt: { status: "unanswered", reason: "aborted" }, messages: [] };

export class ConversationSubmissionQueue {
  private submissions: QueuedSubmission[] = [];

  constructor(private readonly conversationID: string) {}

  get isEmpty() { return !this.submissions.length; }
  get queuedMessages() { return this.submissions.map(({ id, message }): QueuedMessage => ({ id, ...message })); }

  append(message: Omit<QueuedMessage, "id">, start: () => Promise<RunResult>) {
    const submission: QueuedSubmission = { id: randomUUID(), message, start, outcome: Promise.withResolvers<RunResult>() };
    this.submissions.push(submission);
    Log.session.info(`Conversation.enqueue id=${this.conversationID} submission=${submission.id} queueDepth=${this.submissions.length}`);
    return submission;
  }

  next() { return this.submissions.shift(); }

  cancel(id: string) {
    const index = this.submissions.findIndex(submission => submission.id === id);
    if (index < 0) return false;
    const [submission] = this.submissions.splice(index, 1);
    submission!.outcome.resolve(cancelled);
    Log.session.info(`Conversation.cancelQueued id=${this.conversationID} submission=${id} queueDepth=${this.submissions.length}`);
    return true;
  }

  withdraw() {
    const taken = this.submissions.filter(submission => submission.message.editable);
    this.submissions = this.submissions.filter(submission => !submission.message.editable);
    for (const submission of taken) submission.outcome.resolve(cancelled);
    Log.session.info(`Conversation.withdraw id=${this.conversationID} taken=${taken.length} queueDepth=${this.submissions.length}`);
    return taken.map(submission => submission.message);
  }

  cancelAll() {
    const drained = this.submissions;
    this.submissions = [];
    for (const submission of drained) submission.outcome.resolve(cancelled);
    if (drained.length) Log.session.info(`Conversation.cancelAll id=${this.conversationID} cancelled=${drained.length}`);
  }
}
