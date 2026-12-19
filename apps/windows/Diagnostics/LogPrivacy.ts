const replacements: readonly (readonly [RegExp, string])[] = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>"],
  [/(["']?\b(?:authorization|cookie|set-cookie|(?:access|refresh|id|session)[_-]?token|token|api[_-]?key|client[_-]?secret|password|secret)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,}]+)/gi, "$1<redacted>"],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted>"],
  [/\bsk-[A-Za-z0-9_-]{12,}/g, "sk-<redacted>"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,})/g, "github_<redacted>"],
  [/\bAIza[A-Za-z0-9_-]{12,}/g, "AIza<redacted>"],
];

const bounded = (value: string, limit: number) => value.length > limit ? `${value.slice(0, limit)}… chars=${value.length}` : value;
const redactSegment = (value: string) => value.length > 32 ? "<redacted>" : value;
const redactPath = (value: string) => value.split("/").map(redactSegment).join("/");

export const LogPrivacy = {
  url(raw: string) {
    const url = URL.parse(raw);
    if (!url) return bounded(redactPath(raw.split(/[?#]/)[0]!), 240);
    const keys = [...new Set([...url.searchParams.keys()].map(redactSegment))].sort().join(",");
    return bounded(`${url.protocol}//${url.host}${redactPath(url.pathname)}${keys ? "?keys=" + keys : ""}`, 240);
  },
  text(raw: string, limit = 512) {
    const linked = raw.replace(/\b(?:https?|wss?):\/\/[^\s"'<>`)\]}]+/gi, LogPrivacy.url);
    return bounded(replacements.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), linked), limit);
  },
};
