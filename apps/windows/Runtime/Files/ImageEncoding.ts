import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { nativeImage, type NativeImage } from "electron";
import { bytesHash } from "../Storage/StorageRoot";

export type PreparedImage = { data: Uint8Array; mimeType: string };

const maxDimension = 1568;
const jpegQuality = 85;
const prepared = new Map<string, PreparedImage>();

function orientation(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 4 || view.getUint16(0) !== 0xffd8) return 1;
  for (let offset = 2; offset + 4 <= data.length;) {
    const marker = view.getUint16(offset), length = view.getUint16(offset + 2);
    if ((marker & 0xff00) !== 0xff00 || marker === 0xffda || length < 2) return 1;
    const header = offset + 10;
    if (marker === 0xffe1 && header + 8 <= data.length && view.getUint32(offset + 4) === 0x45786966) {
      const little = view.getUint16(header) === 0x4949;
      const directory = header + view.getUint32(header + 4, little);
      if (directory + 2 > data.length) return 1;
      const count = view.getUint16(directory, little);
      for (let index = 0; index < count; index++) {
        const entry = directory + 2 + index * 12;
        if (entry + 12 > data.length) return 1;
        if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
      }
      return 1;
    }
    offset += 2 + length;
  }
  return 1;
}

function sourcePoint(orientation: number, x: number, y: number, right: number, bottom: number): [number, number] {
  switch (orientation) {
    case 2: return [right - x, y];
    case 3: return [right - x, bottom - y];
    case 4: return [x, bottom - y];
    case 5: return [y, x];
    case 6: return [y, bottom - x];
    case 7: return [right - y, bottom - x];
    case 8: return [right - y, x];
    default: return [x, y];
  }
}

function upright(image: NativeImage, orientation: number) {
  if (orientation < 2 || orientation > 8) return image;
  const { width, height } = image.getSize();
  const source = new Uint32Array(Uint8Array.from(image.toBitmap()).buffer);
  const size = orientation >= 5 ? { width: height, height: width } : { width, height };
  const target = new Uint32Array(source.length);
  for (let y = 0; y < size.height; y++) for (let x = 0; x < size.width; x++) {
    const [fromX, fromY] = sourcePoint(orientation, x, y, width - 1, height - 1);
    target[y * size.width + x] = source[fromY * width + fromX]!;
  }
  return nativeImage.createFromBitmap(Buffer.from(target.buffer), size);
}

function scaled(image: NativeImage) {
  const { width, height } = image.getSize();
  if (Math.max(width, height) <= maxDimension) return image;
  return image.resize({ ...width >= height ? { width: maxDimension } : { height: maxDimension }, quality: "best" });
}

export const ImagePreparer = {
  prepare(data: Uint8Array, mimeType: string): PreparedImage {
    if (mimeType !== "image/png" && mimeType !== "image/jpeg") return { data, mimeType };
    const key = bytesHash(data);
    const known = prepared.get(key);
    if (known) return known;
    const image = nativeImage.createFromBuffer(Buffer.from(data));
    const { width, height } = image.getSize();
    const turn = mimeType === "image/jpeg" ? orientation(data) : 1;
    if (image.isEmpty() || turn === 1 && Math.max(width, height) <= maxDimension) return { data, mimeType };
    const output = upright(scaled(image), turn);
    const value = { data: mimeType === "image/png" ? output.toPNG() : output.toJPEG(jpegQuality), mimeType };
    prepared.set(key, value);
    if (prepared.size > 24) prepared.delete(prepared.keys().next().value!);
    return value;
  },

  async convert(name: string, data: Uint8Array): Promise<PreparedImage | undefined> {
    if (!/^\.hei[cf]$/i.test(extname(name))) return undefined;
    const folder = await mkdtemp(join(tmpdir(), "openox-image-"));
    try {
      const path = join(folder, "image" + extname(name));
      await writeFile(path, data);
      const image = await nativeImage.createThumbnailFromPath(path, { width: maxDimension, height: maxDimension }).catch(() => undefined);
      return image && !image.isEmpty() ? { data: image.toJPEG(jpegQuality), mimeType: "image/jpeg" } : undefined;
    } finally { await rm(folder, { recursive: true, force: true }); }
  },
};
