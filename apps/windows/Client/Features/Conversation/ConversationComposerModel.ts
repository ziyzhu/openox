export function websiteAddress(address: string) {
  const value = address.trim();
  if (!value || /\s/.test(value)) return;
  const url = URL.parse(value.includes("://") ? value : "https://" + value);
  return url && ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url.href : undefined;
}

export function websiteURL(text: string) {
  const value = text.trim();
  return value.includes("://") || /^[^/?#]+\.[a-z]{2,}(?:[/?#].*)?$/i.test(value) ? websiteAddress(value) : undefined;
}

export function websiteQuery(text: string) {
  let value = text.trim().toLowerCase();
  if (value.length < 2 || /\s/.test(value)) return;
  for (const prefix of ["https://", "http://", "www."]) if (value.startsWith(prefix)) value = value.slice(prefix.length);
  return value && !/[/?#]/.test(value) ? value : undefined;
}

export function websiteSuggestions(query: string, sites: readonly string[]) {
  const order = (site: string) => site.startsWith(query) ? 0 : 1;
  return sites.filter(site => site !== query && (site.startsWith(query) || site.includes("." + query)))
    .sort((a, b) => order(a) - order(b) || a.length - b.length || (a < b ? -1 : 1)).slice(0, 5);
}

const unspaced = /[\u0E00-\u0EFF\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u;
export function dictationSeparator(draft: string, text: string) {
  const last = [...draft].at(-1), first = [...text][0];
  return !last || !first || /\s/.test(last) || unspaced.test(last) || unspaced.test(first) ? "" : " ";
}
