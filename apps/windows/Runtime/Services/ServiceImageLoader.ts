import { nativeImage } from "electron";
import { Log, errorText } from "../../Diagnostics/Logging";
import { requestPublic } from "./Web/PublicWeb/WebFetchClient";
import { websiteSite } from "./Web/WebsitePublicSuffixList";

export type RemoteMCPIcon = { src: string; mimeType?: string; sizes?: string[]; theme?: string };

const maxBytes = 1024 * 1024;
const requestTimeout = 15_000;
const totalTimeout = 30_000;
const signatures = [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0xff, 0xd8, 0xff], [0x00, 0x00, 0x01, 0x00]];
const types = ["image/png", "image/jpeg", "image/jpg", "image/x-icon", "image/vnd.microsoft.icon"];

function supports(mimeType?: string | null) {
  return mimeType === undefined || mimeType === null || types.includes(mimeType.trim().toLowerCase());
}

function rank(icon: RemoteMCPIcon, preferredTheme?: string) {
  const theme = icon.theme === preferredTheme ? 3 : icon.theme === undefined ? 2 : 1;
  const size = Math.max(0, ...(icon.sizes ?? []).flatMap(value => {
    const [width, height] = value.toLowerCase().split("x").map(Number);
    return width! > 0 && height! > 0 && Number.isInteger(width) && Number.isInteger(height) ? [Math.min(width! * height!, 1_000_000)] : [];
  }));
  return theme * 1_000_001 + size;
}

function sorted(icons: RemoteMCPIcon[], preferredTheme?: string) {
  return icons.map((icon, offset) => ({ icon, offset, rank: rank(icon, preferredTheme) }))
    .sort((left, right) => left.rank === right.rank ? left.offset - right.offset : right.rank - left.rank).map(item => item.icon);
}

function dataURI(source: string) {
  if (!source.toLowerCase().startsWith("data:image/")) return;
  const comma = source.indexOf(",");
  const metadata = source.slice(0, comma).toLowerCase();
  const data = comma > 0 && metadata.endsWith(";base64") && supports(metadata.slice(5, -7)) ? Buffer.from(source.slice(comma + 1), "base64") : undefined;
  if (!data?.length || data.length > maxBytes) {
    Log.service.info("Service.icon rejected reason=invalidOrOversizedDataURI");
    return;
  }
  return data;
}

function allows(url: URL, endpoint: URL) {
  if (url.username || url.password || url.protocol !== "https:") return false;
  try { return websiteSite(url.origin) === websiteSite(endpoint.origin); } catch { return false; }
}

async function download(url: URL, signal: AbortSignal) {
  try {
    const response = await requestPublic(url, { httpsOnly: true, method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]), maximumBytes: maxBytes,
      headers: { Accept: "image/png, image/jpeg, image/x-icon, image/vnd.microsoft.icon" } });
    if (response.status < 200 || response.status > 299) throw new Error("httpStatus(" + response.status + ")");
    if (!supports(response.headers.get("content-type")?.split(";")[0])) throw new Error("unsupportedType");
    return response.body;
  } catch (error) {
    Log.service.error(`Service.icon failed url=${url.origin} reason=${errorText(error)}`);
  }
}

function normalized(data: Buffer) {
  if (!signatures.some(signature => signature.every((byte, index) => data[index] === byte))) {
    Log.service.info("Service.icon rejected reason=unsupportedType");
    return;
  }
  const image = nativeImage.createFromBuffer(data);
  const { width, height } = image.getSize();
  if (image.isEmpty() || width > 4096 || height > 4096) {
    Log.service.info(`Service.icon rejected reason=${image.isEmpty() ? "decode" : "pixelLimit"} bytes=${data.length}`);
    return;
  }
  const scaled = Math.max(width, height) > 256 ? image.resize(width >= height ? { width: 256, quality: "best" } : { height: 256, quality: "best" }) : image;
  Log.service.info(`Service.icon decoded width=${scaled.getSize().width} height=${scaled.getSize().height}`);
  return scaled.toDataURL();
}

export const ServiceImageLoader = {
  async data(icons: RemoteMCPIcon[], endpoint: URL, preferredTheme: string | undefined, signal: AbortSignal) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(totalTimeout)]);
    for (const icon of sorted(icons.slice(0, 32), preferredTheme)) {
      if (bounded.aborted) return;
      if (!supports(icon.mimeType)) {
        Log.service.info("Service.icon rejected reason=unsupportedType");
        continue;
      }
      const inline = dataURI(icon.src);
      if (inline) {
        const image = normalized(inline);
        if (image) return image;
        continue;
      }
      let url: URL;
      try { url = new URL(icon.src); } catch { continue; }
      if (!allows(url, endpoint)) continue;
      const data = await download(url, bounded);
      const image = data && normalized(data);
      if (image) return image;
    }
  },
};
