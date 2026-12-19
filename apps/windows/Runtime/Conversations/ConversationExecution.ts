export type ConversationAttention = "inputNeeded" | "permissionNeeded" | "loginNeeded" | "verificationNeeded" | "paymentNeeded";

export const attentionBodies: Record<ConversationAttention, string> = {
  inputNeeded: "Input needed",
  permissionNeeded: "Permission needed",
  loginNeeded: "Login needed",
  verificationNeeded: "Verification needed",
  paymentNeeded: "Payment needed",
};

export interface ConversationFeedback {
  readonly isBackground: boolean;
  notifyAttention(conversationID: string, identifier: string, title: string, body: string, isCurrent: () => boolean): Promise<boolean>;
  dismissAttention(identifier: string): void;
  showInApp(conversationID: string, title: string, body: string): void;
  notifyCompletion(id: string, title: string, body: string): void;
}
