import { errorText } from "../../Diagnostics/Logging";
import { inspectBrowserPDF } from "../Services/Web/PublicWeb/WebFetchClient";
import { bytesHash, fileBytes } from "../Storage/StorageRoot";

const extracted = new Map<string, Promise<string>>();
const limits = { maxBytes: 200 * 1024, maxPages: 100 };

async function extract(data: Uint8Array) {
  if (data.byteLength > fileBytes) throw new Error("PDF too large.");
  const pdf = await inspectBrowserPDF(data, "file:///document.pdf", limits, AbortSignal.timeout(60_000));
  const pages = pdf.pages === 1 ? "1 page" : pdf.pages + " pages";
  if (!pdf.text?.trim()) return `[PDF, ${pages}, with no readable text. It may be a scan.]`;
  return `[PDF, ${pages}. Extracted text:]\n${pdf.text}${pdf.truncated ? "\n\n[PDF text truncated]" : ""}`;
}

export const PDFPreparer = {
  text(data: Uint8Array) {
    const key = bytesHash(data);
    const known = extracted.get(key);
    if (known) return known;
    const pending = extract(data).catch(error => {
      extracted.delete(key);
      return `[${/encrypt|password/i.test(errorText(error)) ? "Encrypted PDFs aren't supported." : "Couldn't read the PDF."}]`;
    });
    extracted.set(key, pending);
    if (extracted.size > 12) extracted.delete(extracted.keys().next().value!);
    return pending;
  },
};
