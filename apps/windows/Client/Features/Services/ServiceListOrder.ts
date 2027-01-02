const conversationDomains = ["chatgpt.com", "claude.ai", "gemini.google.com", "grok.com", "chat.deepseek.com", "www.perplexity.ai", "copilot.com", "www.kimi.com",
  "qwen.ai", "doubao.com", "chat.z.ai", "muse.ai"];

export function serviceRank(domain: string) {
  const index = conversationDomains.indexOf(domain);
  return index < 0 ? conversationDomains.length : index;
}
