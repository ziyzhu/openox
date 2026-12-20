import { Notification } from "electron";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { ConversationFeedback } from "./ConversationExecution";

type FeedbackOptions = {
  isBackground: () => boolean;
  notificationsEnabled: () => boolean;
  localize: (text: string) => string;
  open: (conversationID: string) => void;
  showInApp: (conversationID: string, title: string, body: string) => void;
  simulated: boolean;
};

export class WindowsConversationFeedback implements ConversationFeedback {
  private shown = new Map<string, Notification>();

  constructor(private readonly options: FeedbackOptions) {}

  get isBackground() { return this.options.isBackground(); }

  async notifyAttention(conversationID: string, identifier: string, title: string, body: string, isCurrent: () => boolean) {
    return this.deliverIfAuthorized(identifier, title, this.options.localize(body), conversationID, isCurrent);
  }

  dismissAttention(identifier: string) {
    this.shown.get(identifier)?.close();
    this.shown.delete(identifier);
  }

  showInApp(conversationID: string, title: string, body: string) {
    this.present(conversationID, title, this.options.localize(body));
  }

  private present(conversationID: string, title: string, body: string) {
    this.options.showInApp(conversationID, title, body);
    Log.session.info(`Conversation.notify inApp id=${conversationID}`);
  }

  notifyCompletion(id: string, title: string, body: string) {
    if (!this.isBackground) {
      this.present(id, title, body);
      return;
    }
    try {
      if (this.deliverIfAuthorized(`conversation.${id}`, title, body.slice(0, 220), id)) Log.session.info(`Conversation.notify posted id=${id} bodyChars=${body.length}`);
      else Log.session.info(`Conversation.notify skipped id=${id} reason=notAuthorized`);
    } catch (error) {
      Log.session.error(`Conversation.notify add failed id=${id} error=${errorText(error)}`);
    }
  }

  private deliverIfAuthorized(identifier: string, title: string, body: string, conversationID: string, isCurrent: () => boolean = () => true) {
    if (!this.options.notificationsEnabled() || !Notification.isSupported() || !isCurrent()) return false;
    if (this.options.simulated) {
      Log.app.info(`Notification.simulated identifier=${identifier} title=${JSON.stringify(title)} body=${JSON.stringify(body)}`);
      return true;
    }
    const notice = new Notification({ title, body });
    notice.on("click", () => this.options.open(conversationID));
    notice.on("close", () => { if (this.shown.get(identifier) === notice) this.shown.delete(identifier); });
    this.shown.set(identifier, notice);
    notice.show();
    return true;
  }
}
