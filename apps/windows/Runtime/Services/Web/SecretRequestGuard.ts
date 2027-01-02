import type { Session } from "electron";
import { createServer } from "node:http";
import { resolvePublicHostAddress } from "./PublicWeb/WebFetchClient";
import { connect, type Socket } from "node:net";
import { once } from "node:events";
import { registrableWebsiteSite } from "./WebsitePublicSuffixList";

const isolatedPartitions = new WeakSet<Session>();
const activePartitions = new WeakMap<Session, string>();

export function credentialDomain(domain: string) {
  const canonical = domain.toLowerCase().replace(/\.+$/, "");
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(canonical) ||
    !registrableWebsiteSite(canonical)) throw new Error("The credential owner must have a valid website domain.");
  return canonical;
}

function isSecretDestination(input: string, domain: string) {
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.port) return false;
  if (url.protocol !== "https:" && url.protocol !== "wss:") return false;
  const host = url.hostname.replace(/\.+$/, "").toLowerCase();
  return host === domain || host.endsWith("." + domain);
}

export function allowsProtectedDocument(partition: Session, origin: string) {
  const domain = activePartitions.get(partition);
  return !!domain && isSecretDestination(origin, domain);
}

export function isProtectedPartition(partition: Session) {
  return isolatedPartitions.has(partition);
}

export async function protectSecretPartition(partition: Session, domain: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (partition.isPersistent() || isolatedPartitions.has(partition)) throw new Error("Use a fresh in-memory browser session for protected sign-in.");
  const canonical = credentialDomain(domain);
  isolatedPartitions.add(partition);
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_view, _name, allow) => allow(false));
  const sockets = new Set<Socket>();
  const server = createServer((_request, response) => response.writeHead(403).end());
  server.headersTimeout = 5_000;
  server.on("clientError", (_error, client) => client.destroy());
  const add = (socket: Socket) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); };
  const close = () => {
    activePartitions.delete(partition);
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  server.on("connection", add);
  server.on("connect", (request, client, pending) => {
    const authority = request.url ?? "";
    const url = URL.parse("https://" + authority);
    if (signal.aborted || !url || authority !== url.hostname + ":443" || !isSecretDestination(url.href, canonical)) {
      return client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
    void resolvePublicHostAddress(url.hostname).then(address => {
      if (signal.aborted || client.destroyed) return;
      const upstream = connect({ host: address, port: 443, family: address.includes(":") ? 6 : 4 });
      add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      upstream.once("connect", () => {
        if (client.destroyed || signal.aborted) { upstream.destroy(); return; }
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (pending.length) upstream.write(pending);
        client.pipe(upstream).pipe(client);
      });
    }).catch(() => client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"));
  });
  signal.addEventListener("abort", close, { once: true });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The protected browser could not start.");
    await partition.setProxy({ mode: "fixed_servers", proxyRules: "http=127.0.0.1:" + address.port + ";https=127.0.0.1:" + address.port,
      proxyBypassRules: "<-loopback>" });
    await partition.closeAllConnections();
    signal.throwIfAborted();
    activePartitions.set(partition, canonical);
    return () => { signal.removeEventListener("abort", close); close(); };
  } catch (error) {
    signal.removeEventListener("abort", close);
    close();
    throw error;
  }
}
