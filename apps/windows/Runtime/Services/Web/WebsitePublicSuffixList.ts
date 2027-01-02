import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { join } from "node:path";

const rules = new Set(readFileSync(join(__dirname, "public-suffix-list", "public_suffix_list.dat"), "utf8")
  .split(/\r?\n/).map(line => line.split("//", 1)[0]!.trim()).filter(Boolean).map(rule => {
    const marker = rule.startsWith("*.") ? "*." : rule.startsWith("!") ? "!" : "";
    return marker + domainToASCII(rule.slice(marker.length));
  }));

export function websiteSite(origin: string) {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return registrableWebsiteSite(host) ?? host;
}

export function registrableWebsiteSite(host: string) {
  if (isIP(host)) return host;
  return registrableDomain(host, rules);
}

export function websiteSuffixRules(hosts: string[]) {
  return [...rules].filter(rule => {
    const suffix = rule.replace(/^\*\.|^!/, "");
    return hosts.some(host => host === suffix || host.endsWith("." + suffix) || suffix.endsWith("." + host));
  });
}

export function registrableDomain(host: string, rules: ReadonlySet<string>) {
  const labels = host.split(".");
  let suffixCount = 1;
  for (const [index] of labels.entries()) {
    const suffix = labels.slice(index).join(".");
    if (rules.has("!" + suffix)) return suffix;
    const wildcard = "*." + labels.slice(index + 1).join(".");
    if (rules.has(suffix) || rules.has(wildcard)) suffixCount = Math.max(suffixCount, labels.length - index);
  }
  return labels.length > suffixCount ? labels.slice(-(suffixCount + 1)).join(".") : undefined;
}
