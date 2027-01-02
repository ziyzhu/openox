import { SaxesParser, type SaxesTagNS } from "saxes";

export function boundUTF8(value: string, maximum: number) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maximum) return { text: value, truncated: false };
  let end = maximum;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", 0, end), truncated: true };
}

type Element = { tag: SaxesTagNS; base: URL };
type ActiveField = { depth: number; key: string; link: boolean; text: string };
const atomNamespace = "http://www.w3.org/2005/Atom";
const rssNamespace = "http://purl.org/rss/1.0/";
const rdfNamespace = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const contentNamespace = "http://purl.org/rss/1.0/modules/content/";
const dateNamespace = "http://purl.org/dc/elements/1.1/";

function feedField(tag: SaxesTagNS) {
  const standard = tag.uri === "" || tag.uri === rssNamespace || tag.uri === atomNamespace;
  switch (tag.local) {
    case "title": case "updated": case "summary": case "content": return standard ? tag.local : undefined;
    case "id": case "published": return tag.local;
    case "description": return "summary";
    case "guid": return standard ? "id" : undefined;
    case "link": return standard ? "url" : undefined;
    case "pubDate": return standard ? "published" : undefined;
    case "encoded": return tag.uri === contentNamespace ? "content" : undefined;
    case "date": return tag.uri === dateNamespace ? "published" : undefined;
  }
}

export function parseWebFeed(text: string, url: URL, maximum: number) {
  if (!/^\s*</.test(text) || !/<(?:[\w.-]+:)?(?:rss|RDF|feed)(?:\s|>)/.test(text)) return;
  let format: "atom" | "rss" | "rdf" | undefined;
  const stack: Element[] = [];
  const metadata: Record<string, string> = {};
  const entries: Record<string, string>[] = [];
  let entry: { value: Record<string, string>; depth: number } | undefined;
  let field: ActiveField | undefined;
  let remaining = maximum;
  let truncated = false;
  const parser = new SaxesParser({ xmlns: true });
  const unrelated = new Error("Not a feed");
  const append = (value: string) => {
    if (!field) return;
    const bounded = boundUTF8(value, Math.max(0, remaining - Buffer.byteLength(field.text)));
    field.text += bounded.text;
    truncated ||= bounded.truncated;
  };
  const store = (key: string, value: string) => {
    if (!value) return;
    if (entry && entries.length >= 100) { truncated = true; return; }
    const bounded = boundUTF8(value, remaining);
    remaining -= Buffer.byteLength(bounded.text);
    truncated ||= bounded.truncated;
    (entry?.value ?? metadata)[key] = bounded.text;
  };
  const storeURL = (address: string, base: URL) => {
    const target = URL.parse(address, base);
    if (target && ["http:", "https:"].includes(target.protocol) && !target.username && !target.password) store("url", target.href);
  };
  parser.on("opentag", tag => {
    const parent = stack.at(-1);
    const base = URL.parse(tag.attributes["xml:base"]?.value ?? "", parent?.base ?? url) ?? parent?.base ?? url;
    stack.push({ tag, base });
    const depth = stack.length;
    if (depth > 256) throw new Error("Web feed exceeds its nesting limit.");
    if (depth === 1) {
      format = tag.local === "feed" && tag.uri === atomNamespace ? "atom" : tag.local === "rss" && !tag.uri ? "rss" :
        tag.local === "RDF" && tag.uri === rdfNamespace ? "rdf" : undefined;
      if (!format) throw unrelated;
      return;
    }
    if (!format) return;
    if (!entry && (format === "atom" ? depth === 2 && tag.local === "entry" && tag.uri === atomNamespace :
      tag.local === "item" && (!tag.uri || tag.uri === rssNamespace) && (depth === 2 && format === "rdf" || depth === 3 && parent?.tag.local === "channel"))) {
      entry = { value: {}, depth };
      return;
    }
    if (field || !(entry ? depth === entry.depth + 1 : format === "atom" ? depth === 2 : depth === 3 && parent?.tag.local === "channel")) return;
    const key = feedField(tag);
    if (!key) return;
    if (key === "url" && format === "atom") {
      const rel = tag.attributes.rel?.value;
      const href = tag.attributes.href?.value;
      if (href && (!rel || rel === "alternate")) storeURL(href, base);
    } else field = { depth, key, link: key === "url", text: "" };
  });
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    const depth = stack.length;
    if (field?.depth === depth) {
      const value = field.text.trim();
      if (value && field.link) storeURL(value, stack.at(-1)!.base);
      else store(field.key, value);
      field = undefined;
    }
    if (entry?.depth === depth) {
      if (Object.keys(entry.value).length) entries.push(entry.value);
      entry = undefined;
    }
    stack.pop();
  });
  try { parser.write(text).close(); }
  catch (error) { if (error !== unrelated && format) throw error; }
  return format ? { feed: { ...metadata, entries }, truncated } : undefined;
}
