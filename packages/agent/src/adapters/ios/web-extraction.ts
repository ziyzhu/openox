import "./encoding";
import { URL, URLSearchParams } from "whatwg-url";
import { extractMarkdown } from "../../core/web-extraction";

Object.assign(globalThis, { URL, URLSearchParams });

export function extract(html: string, url: string) {
  const result = { settled: false, content: "", error: "" };
  void extractMarkdown(html, url).then(content => {
    result.content = content;
    result.settled = true;
  }, () => {
    result.error = "HTML extraction failed";
    result.settled = true;
  });
  return result;
}
