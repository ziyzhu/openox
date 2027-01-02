import { extractMarkdown } from "@openox/agent/web-extraction";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { boundUTF8, parseWebFeed } from "../Runtime/Services/Web/PublicWeb/WebFeed";
import type { WebExtractionInput, WebExtractionResult } from "../Runtime/Services/Web/PublicWeb/WebFetchClient";

async function pdfText(data: Uint8Array, maximum: number, maxPages?: number) {
  const assets = join(__dirname, "pdfjs");
  const asset = (name: string) => pathToFileURL(join(assets, name)).href;
  const directory = (name: string) => join(assets, name).replaceAll("\\", "/") + "/";
  const pdf = await import(asset("pdf.mjs")) as typeof import("pdfjs-dist");
  pdf.GlobalWorkerOptions.workerSrc = asset("pdf.worker.mjs");
  const loading = pdf.getDocument({ data, verbosity: 0, disableFontFace: true, useSystemFonts: false, useWorkerFetch: false,
    cMapUrl: directory("cmaps"), cMapPacked: true, standardFontDataUrl: directory("standard_fonts"), useWasm: false });
  try {
    const document = await loading.promise;
    const pageLimit = Math.min(document.numPages, maxPages ?? document.numPages);
    const sections: string[] = [];
    let remaining = maximum;
    for (let index = 1; index <= pageLimit; index++) {
      const page = await document.getPage(index);
      const items = await page.getTextContent();
      const lines = items.items.flatMap(item => "str" in item ? [item.str + (item.hasEOL ? "\n" : " ")] : []);
      const content = lines.join("").trim();
      if (!content) continue;
      const section = `${sections.length ? "\n\n" : ""}Page ${index}\n${content}`;
      const bounded = boundUTF8(section, remaining);
      sections.push(bounded.text);
      if (bounded.truncated) return { text: sections.join(""), truncated: true, unsupported: null, pages: document.numPages };
      remaining -= Buffer.byteLength(bounded.text);
      page.cleanup();
    }
    const text = sections.join("");
    return { text, truncated: pageLimit < document.numPages, unsupported: text.length ? null : "The PDF has no readable text.", pages: document.numPages };
  } catch {
    return { text: null, truncated: false, unsupported: "The PDF couldn’t be read." };
  } finally { await loading.destroy(); }
}

async function extract(input: WebExtractionInput & { pdfDetails?: true }): Promise<WebExtractionResult & { pages?: number }> {
  const { body, kind, url, options } = input;
  const maximum = options?.maxBytes ?? 33_554_432;
  if (kind === "pdf") {
    const { pages, ...text } = await pdfText(body, maximum, options?.maxPages);
    return { kind, ...text, ...(input.pdfDetails && pages !== undefined ? { pages } : {}) };
  }
  const encoding = body[0] === 0xff && body[1] === 0xfe || body[0] === 0x3c && body[1] === 0 ? "utf-16le" :
    body[0] === 0xfe && body[1] === 0xff || body[0] === 0 && body[1] === 0x3c ? "utf-16be" : "utf-8";
  const prefix = new TextDecoder(encoding).decode(body.subarray(0, 4096)).trimStart();
  let decoded: string | undefined;
  if (prefix.startsWith("<")) {
    const xmlEncoding = /^<\?xml\s+[^>]*?\bencoding\s*=\s*["']([\w.-]+)["']/i.exec(prefix)?.[1];
    try { decoded = new TextDecoder(encoding === "utf-8" && xmlEncoding ? xmlEncoding : encoding, { fatal: true }).decode(body); }
    catch (error) { if (kind !== "file") throw error; }
  }
  if (decoded !== undefined) {
    const feed = parseWebFeed(decoded, new URL(url), options?.maxBytes ?? 65_536);
    if (feed) return { kind: "feed", text: null, unsupported: null, ...feed };
  }
  if (kind === "html") {
    const markdown = await extractMarkdown(decoded ?? new TextDecoder("utf-8", { fatal: true }).decode(body), url);
    if (!markdown.trim()) throw new Error("The HTML document has no readable content.");
    return { kind, ...boundUTF8(markdown, maximum), unsupported: null };
  }
  if (kind === "text") return { kind, ...boundUTF8(decoded ?? new TextDecoder("utf-8", { fatal: true }).decode(body), maximum), unsupported: null };
  return { kind, text: null, truncated: false, unsupported: "No readable text is available for this file." };
}

void extract(workerData as WebExtractionInput).then(value => parentPort!.postMessage({ value }),
  error => parentPort!.postMessage({ error: error instanceof Error ? error.message : "Web extraction failed." }));
