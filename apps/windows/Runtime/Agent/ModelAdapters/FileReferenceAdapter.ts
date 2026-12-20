import type { Api, Model } from "@earendil-works/pi-ai";

const audioTypes = new Set(["audio/wav", "audio/mp3", "audio/aiff", "audio/aac", "audio/ogg", "audio/flac", "audio/mpeg", "audio/m4a"]);
const videoTypes = new Set(["video/mp4", "video/mpeg", "video/mov", "video/avi", "video/x-flv", "video/mpg", "video/webm", "video/wmv", "video/3gpp"]);

const guidance = {
  image: "Image input is unavailable for this model. Use ox.vision.analyze with the file reference/path for on-device OCR and classification, or switch to a model with image input when original pixels are needed.",
  file: "Native input support for this binary format is unavailable or unverified for this model and transport. The read tool cannot decode this binary format. Use an attached service only if it supports extracting this format; otherwise explain the limitation and request a text, image, or PDF export, or a compatible model/provider.",
};

export const FileReferenceAdapter = {
  supportsMedia(type: string, model: Model<Api>) {
    if (model.api !== "google-generative-ai") return false;
    const input: readonly string[] = model.input;
    return audioTypes.has(type) && input.includes("audio") || videoTypes.has(type) && input.includes("video");
  },

  recovery(kind: keyof typeof guidance, path: string) {
    return `Attachment omitted from this model request. Its contents are not included. Available file reference: ${JSON.stringify(path)}. ${guidance[kind]} Do not repeat ox.fs.attach for the same unsupported file. Use only available tools; if extraction is unavailable, explain the limitation instead of claiming to have read the file.`;
  },
};
