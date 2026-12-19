export function isProviderUsageLimit(message: string) {
  const value = message.toLowerCase();
  return ["insufficient_quota", "subscription_sharing_usage_limit_exceeded", "usage limit", "out of budget", "quota exceeded", "quota is exhausted",
    "exceeded your current quota", "billing", "available balance", "gousagelimiterror", "freeusagelimiterror"].some(limit => value.includes(limit));
}
