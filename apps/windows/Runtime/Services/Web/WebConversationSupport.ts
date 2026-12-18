import type { LLMFailureKind } from "../../Agent/LLM/ProviderClient";

export class WebsiteProviderError extends Error {
  constructor(message: string, readonly failureKind: LLMFailureKind = "provider") {
    super(message);
  }
}

export const webConversationPageOwner = (id: string) => "web-conversation:" + id;

export const isWebConversationPage = (owner: string) => owner.startsWith(webConversationPageOwner(""));

export type WebsiteAttachment = { name: string; mimeType: string; data: Uint8Array };
