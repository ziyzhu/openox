type Match = { title: string; url: string | null; snippet: string | null };
export type SearchPage = { service: string; items: Match[]; nextCursor: string | null; scope: string; coverage: "complete" | "partial" | "unknown" };

type Source = { service: string; rank: number; item: Match };

function canonicalURL(value: string | null) {
  const url = value && /^https?:\/\/[^\s]+$/i.test(value) && URL.parse(value);
  if (!url || !["https:", "http:"].includes(url.protocol)) return;
  const kept = url.search.slice(1).split("&").filter(term => {
    const raw = term.split("=", 1)[0]!;
    let name: string;
    try { name = decodeURIComponent(raw).toLowerCase(); } catch { name = raw.toLowerCase(); }
    return !name.startsWith("utm_") && !["gclid", "dclid", "fbclid", "msclkid"].includes(name);
  });
  url.search = kept.join("&");
  return url.href;
}

const lexical = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sourceOrder = (a: Source, b: Source) => a.rank - b.rank || lexical(a.service, b.service) || lexical(a.item.url ?? "", b.item.url ?? "") ||
  lexical(a.item.title, b.item.title) || lexical(a.item.snippet ?? "", b.item.snippet ?? "");

export function mergeSearchResults(pages: SearchPage[]) {
  const canonical = new Map<string, Source[]>();
  const groups: Source[][] = [];
  for (const page of pages) for (const [index, item] of page.items.entries()) {
    const source = { service: page.service, rank: index + 1, item };
    const key = canonicalURL(item.url);
    if (!key) { groups.push([source]); continue; }
    const group = canonical.get(key);
    if (group) group.push(source);
    else canonical.set(key, [source]);
  }
  groups.push(...canonical.values());
  return groups.map(sources => {
    sources.sort(sourceOrder);
    const best = new Map<string, number>();
    for (const source of sources) if (!best.has(source.service)) best.set(source.service, source.rank);
    const score = [...best].sort(([a], [b]) => lexical(a, b)).reduce((total, [, rank]) => total + 1 / (60 + rank), 0);
    return { score, sources };
  }).sort((a, b) => b.score - a.score || sourceOrder(a.sources[0]!, b.sources[0]!)).map(({ score, sources }) => ({ score,
    sources: sources.map(({ service, rank }) => ({ service, rank })) }));
}
