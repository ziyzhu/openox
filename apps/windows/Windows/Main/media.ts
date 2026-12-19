import { extname } from "node:path";

const media: Record<string, string> = { ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain", ".html": "text/html", ".htm": "text/html",
  ".json": "application/json", ".jsonl": "text/plain", ".csv": "text/csv", ".css": "text/css", ".js": "text/plain", ".py": "text/plain", ".xml": "text/xml",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".pdf": "application/pdf", ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg" };
export const mediaType = (name: string) => media[extname(name).toLowerCase()] ?? "application/octet-stream";
