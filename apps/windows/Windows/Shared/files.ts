const documents = new Set((".md .markdown .txt .rtf .csv .tsv .json .xml .log .pdf .png .jpg .jpeg .webp .gif .bmp .tif .tiff .heic .avif .mp4 .m4v .mov .webm .mkv .mp3 .m4a .wav .ogg .flac "
  + ".doc .docx .xls .xlsx .ppt .pptx .odt .ods .odp .epub .zip").split(" "));
export const opensInApp = (name: string) => documents.has(/\.[^./\\]+$/.exec(name)?.[0].toLowerCase() ?? "");

export const isAgentDownload = (path: string) => /^\/?conversations\/\d+\/downloads\//i.test(path);

const fileRoots = new Set(["app", "MEMORY.md", "skills", "repositories", "mounts", "artifacts", "conversations", "tmp", "services"]);
const fileAliases: Record<string, string> = { files: "mounts", history: "conversations", chats: "conversations" };

export function messageFilePath(path: string, conversation?: string) {
  const name = path.replace(/^(?:\.\/)+/, "").replace(/^\//, "");
  const [root = "", ...rest] = name.split("/");
  const alias = fileAliases[root];
  if (alias) return [alias, ...rest].join("/");
  return path.startsWith("/") || fileRoots.has(root) || !conversation || !/^\d+$/.test(conversation) ? name : `conversations/${conversation}/${name}`;
}

export const linkedFiles = (text: string) => [...text.matchAll(/\]\(<?([^)>\s]+)>?(?:\s+"[^"]*")?\)/g)].flatMap(([, link = ""]) => {
  if (/^[a-z][a-z0-9+.-]*:|^#|^\/\//i.test(link)) return [];
  try { return [decodeURIComponent(link)]; } catch { return []; }
});
