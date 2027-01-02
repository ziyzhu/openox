export type LLMFailureKind = "contextOverflow" | "rateLimited" | "network" | "authentication" | "unsupportedInput" | "provider";

export function llmFailureKind(message: string, statusCode?: number): LLMFailureKind {
  if (statusCode === 401 || statusCode === 403) return "authentication";
  if (statusCode === 429) return "rateLimited";
  const value = message.toLowerCase();
  const matches = (needles: string[]) => needles.some(needle => value.includes(needle));
  if (matches(["missing api key", "not logged in", "authorization", "authentication", "unauthorized", "forbidden"])) return "authentication";
  if (matches(["resource_exhausted", "rate limit", "too many requests", "exceeded your current quota", "quota is exhausted"])) return "rateLimited";
  if (matches(["prompt is too long", "request_too_large", "input is too long for requested model", "exceeds the context window", "maximum context length",
    "maximum prompt length", "reduce the length of the messages", "maximum allowed input length", "exceeds the available context size",
    "greater than the context length", "context window exceeds limit", "exceeded model token limit", "configured context size",
    "model_context_window_exceeded", "prompt too long", "range of input length should be", "context_length_exceeded", "context length exceeded",
    "too many tokens", "token limit exceeded"])) return "contextOverflow";
  if (matches(["offline", "network connection", "not connected to the internet", "timed out", "cannot find host", "cannot connect to host"])) return "network";
  return "provider";
}
