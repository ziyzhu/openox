import { Log, errorText } from "../../Diagnostics/Logging";
import { attentionBodies, type ConversationAttention, type ConversationFeedback } from "./ConversationExecution";

export class ConversationInteractionGate {
  private attentionNotificationID?: string;
  private pending?: { attention: ConversationAttention; key: string; isPending: () => boolean };

  constructor(private readonly conversationID: string, private readonly title: () => Promise<string>, private readonly feedback: ConversationFeedback) {}

  announce(attention: ConversationAttention, key: string, isPending: () => boolean) {
    this.pending = { attention, key, isPending };
    if (!this.feedback.isBackground) {
      void this.title().then(title => { if (isPending()) this.feedback.showInApp(this.conversationID, title, attentionBodies[attention]); },
        error => Log.session.error(`Conversation.attentionNotify failed id=${key} error=${errorText(error)}`));
      return;
    }
    if (this.attentionNotificationID !== undefined) return;
    this.deliverAttentionNotification(attention, key, isPending);
  }

  notifyPending() {
    if (!this.pending || this.attentionNotificationID !== undefined || !this.feedback.isBackground || !this.pending.isPending()) return;
    this.deliverAttentionNotification(this.pending.attention, this.pending.key, this.pending.isPending);
  }

  clearAttentionNotification(key?: string) {
    if (key === undefined || this.pending?.key === key) this.pending = undefined;
    const identifier = this.attentionNotificationID;
    if (identifier === undefined || key !== undefined && identifier !== this.identifier(key)) return;
    this.attentionNotificationID = undefined;
    this.feedback.dismissAttention(identifier);
    Log.session.info(`Conversation.attentionNotify cleared id=${identifier}`);
  }

  private identifier(key: string) {
    return `conversation.attention.${this.conversationID}.${key}`;
  }

  private deliverAttentionNotification(attention: ConversationAttention, key: string, isPending: () => boolean) {
    const identifier = this.identifier(key);
    this.attentionNotificationID = identifier;
    void this.title().then(title => this.feedback.notifyAttention(this.conversationID, identifier, title, attentionBodies[attention],
      () => isPending() && this.feedback.isBackground)).then(
      delivered => Log.session.info(`Conversation.attentionNotify id=${key} attention=${attention} delivered=${delivered}`),
      error => Log.session.error(`Conversation.attentionNotify failed id=${key} error=${errorText(error)}`));
  }
}
