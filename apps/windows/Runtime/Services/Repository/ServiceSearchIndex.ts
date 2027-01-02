import { Log } from "../../../Diagnostics/Logging";
import type { ServiceMatch } from "../../../Windows/Shared/contracts";

export type SearchableService = { id: string; domain: string; name: string; description: string; actions: { id: string; label?: string; description?: string }[] };
type ActionDoc = { service: string; actionID?: string; actionLabel?: string; tokens: string[] };

const stopwords = new Set(["the", "a", "an", "and", "or", "of", "to", "for", "in", "on", "is", "are", "your", "you", "with", "by", "this", "that", "my", "me", "it", "as", "at",
  "from", "all", "no", "via", "read", "only"]);
const ignoredDomains = new Set(["com", "org", "net", "io", "ai", "co", "cn"]);
const words = new Intl.Segmenter(undefined, { granularity: "word" });
const tokenize = (text: string) => [...words.segment(text.toLowerCase())].filter(part => part.isWordLike && !stopwords.has(part.segment)).map(part => part.segment);
const domainTokens = (value: string) => value.split(/[^\p{L}\p{N}]+/u).filter(token => token && !ignoredDomains.has(token));

function normalizedDomainIdentifier(value: string) {
  const result = value.trim().toLowerCase();
  return /\s/.test(result) ? result : result.replace(/^.*?:\/\//, "").replace(/[/?#].*$/s, "").replace(/^www\./, "").replace(/\.+$/, "");
}

function flatten({ id, name, description, actions }: SearchableService): ActionDoc[] {
  const doc = (text: (string | undefined)[], actionID?: string, actionLabel?: string) => ({ service: id, actionID, actionLabel, tokens: tokenize(text.filter(Boolean).join(". ")) });
  return actions.length ? actions.map(action => doc([name, description, action.label, action.description], action.id, action.label ?? action.id)) : [doc([name, description])];
}

export class ServiceSearchIndex {
  private readonly docs: ActionDoc[];
  private readonly frequency = new Map<string, number>();
  private readonly averageLength: number;

  constructor(private readonly services: SearchableService[]) {
    this.docs = services.flatMap(flatten);
    for (const { tokens } of this.docs) for (const token of new Set(tokens)) this.frequency.set(token, (this.frequency.get(token) ?? 0) + 1);
    this.averageLength = this.docs.reduce((total, { tokens }) => total + tokens.length, 0) / (this.docs.length || 1) || 1;
  }

  search(raw: string): ServiceMatch[] {
    const query = raw.trim();
    if (!query) return [];
    const best = this.domainScores(query);
    const scored = this.lexicalScores(new Set(tokenize(query)));
    const highest = Math.max(...scored.map(item => item.score), Number.MIN_VALUE);
    for (const { doc, score } of scored) {
      const current = best.get(doc.service);
      if (!current || current.score < score / highest) best.set(doc.service, { id: doc.service, action: doc.actionID, label: doc.actionLabel, score: score / highest });
    }
    const hits = [...best.values()].sort((a, b) => b.score - a.score);
    Log.service.info(`ServiceSearchIndex.search chars=${query.length} lexical=${scored.length} hits=${hits.length} top=${hits[0]?.score ?? 0}`);
    return hits.map(({ id, action, label }) => ({ id, action, label }));
  }

  private lexicalScores(query: Set<string>) {
    const k1 = 1.5, b = 0.75;
    return this.docs.flatMap(doc => {
      let score = 0;
      for (const term of query) {
        const matches = doc.tokens.filter(token => token.startsWith(term));
        if (!matches.length) continue;
        const rarity = Math.max(...matches.map(token => {
          const count = this.frequency.get(token)!;
          return Math.log(1 + (this.docs.length - count + 0.5) / (count + 0.5));
        }));
        score += rarity * matches.length * (k1 + 1) / (matches.length + k1 * (1 - b + b * doc.tokens.length / this.averageLength));
      }
      return score > 0 ? [{ doc, score }] : [];
    });
  }

  private domainScores(query: string) {
    const scores = new Map<string, ServiceMatch & { score: number }>();
    const identifier = normalizedDomainIdentifier(query);
    if (!identifier) return scores;
    const tokens = domainTokens(identifier);
    for (const { id, domain } of this.services) {
      const normalized = normalizedDomainIdentifier(domain);
      const score = normalized === identifier ? 3 : normalized.startsWith(identifier) ? 2
        : tokens.length && tokens.every(token => domainTokens(normalized).some(candidate => candidate.startsWith(token))) ? 1.75 : 0;
      if (score) scores.set(id, { id, score });
    }
    return scores;
  }
}
