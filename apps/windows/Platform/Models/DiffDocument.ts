type Kind = "context" | "addition" | "deletion" | "metadata" | "hunk";
export type DiffLine = { text: string; kind: "context" | "addition" | "deletion"; old?: number; new?: number };
export type DiffFile = { id: number; oldPath?: string; newPath?: string; change: "modified" | "added" | "deleted" | "renamed" | "binary"; hunks: { id: number; lines: DiffLine[] }[] };
export type DiffDocument = { files: DiffFile[]; lines: DiffLine[] };

const metadata = /^(?:diff |index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |Binary files |GIT binary patch|literal |delta )/;
const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

function unquote(value: string) {
  if (!/^".*"$/.test(value)) return value;
  const parts = value.slice(1, -1).match(/\\[0-7]{1,3}|\\.|[^\\]+/gs) ?? [];
  const encoder = new TextEncoder();
  const bytes = parts.flatMap(part => {
    if (/^\\[0-7]/.test(part)) return [Number.parseInt(part.slice(1), 8) & 255];
    if (part.startsWith("\\")) return [escapes[part[1]!] ?? part.charCodeAt(1)];
    return [...encoder.encode(part)];
  });
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function path(raw: string, strip = true) {
  const value = unquote(raw.split("\t", 1)[0]!.trim());
  if (!value || value === "/dev/null") return undefined;
  return strip ? value.replace(/^[ab]\//, "") : value;
}

function cursor(text: string) {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
  return match ? { old: Number(match[1]), oldLeft: Number(match[2] ?? 1), new: Number(match[3]), newLeft: Number(match[4] ?? 1) } : undefined;
}

export const supportsDiff = (language?: string) => ["diff", "patch"].includes(language?.trim().toLowerCase() ?? "");

export function parseDiff(source: string): DiffDocument {
  const files: DiffFile[] = [];
  const lines: DiffLine[] = [];
  let file: DiffFile | undefined;
  let headers = false;
  let hunk: ReturnType<typeof cursor>;
  const begin = (id: number, values: Partial<DiffFile> = {}) => { file = { id, change: "modified", hunks: [], ...values }; files.push(file); headers = true; };
  source.split("\n").forEach((text, index) => {
    let kind: Kind;
    let numbers: Pick<DiffLine, "old" | "new"> = {};
    if (text.startsWith("@@")) { kind = "hunk"; hunk = cursor(text); }
    else if (text.startsWith("\\")) kind = "metadata";
    else {
      const candidate = text.startsWith("+") ? "addition" : text.startsWith("-") ? "deletion" : "context";
      const before = candidate !== "addition", after = candidate !== "deletion";
      if (hunk && (text.startsWith(" ") || candidate !== "context") && (!before || hunk.oldLeft > 0) && (!after || hunk.newLeft > 0)) {
        kind = candidate;
        numbers = { ...before ? { old: hunk.old } : {}, ...after ? { new: hunk.new } : {} };
        if (before) { hunk.old++; hunk.oldLeft--; }
        if (after) { hunk.new++; hunk.newLeft--; }
      } else { hunk = undefined; kind = metadata.test(text) ? "metadata" : candidate; }
    }
    const line = kind === "metadata" || kind === "hunk" ? undefined : { text: text.startsWith(" ") || kind !== "context" ? text.slice(1) : text, kind, ...numbers };
    if (line) lines.push(line);
    if (text.startsWith("diff --git ")) {
      const paths = text.slice(11);
      const boundary = paths.search(/ "?b\//);
      begin(index, { oldPath: path(boundary < 0 ? paths : paths.slice(0, boundary)), newPath: boundary < 0 ? undefined : path(paths.slice(boundary + 1)) });
    } else if (kind === "metadata" && text.startsWith("--- ")) {
      if (!headers) begin(index);
      file!.oldPath = path(text.slice(4));
      if (!file!.oldPath) file!.change = "added";
      headers = false;
    } else if (kind === "metadata" && text.startsWith("+++ ")) {
      if (!file) begin(index);
      file!.newPath = path(text.slice(4));
      if (!file!.newPath) file!.change = "deleted";
      headers = false;
    } else if (!file) return;
    else if (text.startsWith("rename from ")) { file.oldPath = path(text.slice(12), false); file.change = "renamed"; }
    else if (text.startsWith("rename to ")) { file.newPath = path(text.slice(10), false); file.change = "renamed"; }
    else if (text.startsWith("new file mode ")) file.change = "added";
    else if (text.startsWith("deleted file mode ")) file.change = "deleted";
    else if (text.startsWith("Binary files ") || text === "GIT binary patch") file.change = "binary";
    else if (kind === "hunk") { file.hunks.push({ id: index, lines: [] }); headers = false; }
    else if (line && text && file.change !== "binary") {
      if (!file.hunks.length) file.hunks.push({ id: index, lines: [] });
      file.hunks.at(-1)!.lines.push(line);
      headers = false;
    }
  });
  return { files, lines };
}
