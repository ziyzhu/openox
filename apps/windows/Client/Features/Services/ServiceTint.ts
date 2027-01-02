const brandedTints: Record<string, number> = { "ios:browser": 0x007aff };

function tintFor(seed: string) {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(seed)) h = Math.imul(h ^ byte, 0x01000193) >>> 0;
  const r = 0x40 + (h & 0x7f), g = 0x40 + ((h >>> 8) & 0x7f), b = 0x40 + ((h >>> 16) & 0x7f);
  return (r << 16) | (g << 8) | b;
}

export function serviceDomain(id: string) {
  return id.startsWith("device:") ? "ios:" + id.slice(7) : id.slice(id.indexOf(":") + 1);
}

export function serviceTint(id: string) {
  const domain = serviceDomain(id);
  return "#" + (brandedTints[domain] ?? tintFor(domain)).toString(16).padStart(6, "0");
}
