import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { acceptsIngress, currentIngress, verifyIngress, type ServerIngress } from "./ServerIngress";
import type { ProfileRPC } from "./RPC/ProfileRPC";

const maximumClients = 8;
const maximumRequests = 16;
const maximumMessage = 96 * 1024 * 1024;

type Client = { ingress: ServerIngress; tcp: Socket; signal: AbortController; pending: number };

function sameIngress(a: ServerIngress | undefined, b: ServerIngress | undefined) {
  return a?.kind === b?.kind && a?.interface === b?.interface && a?.addresses.join(",") === b?.addresses.join(",");
}

export class ProfileServer {
  private readonly webSocket = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: maximumMessage, clientTracking: false });
  private readonly listeners = new Map<string, Server>();
  private readonly clients = new Map<WebSocket, Client>();
  private ingress?: ServerIngress;
  private monitor?: ReturnType<typeof setInterval>;
  private retryAt = 0;
  private retryDelay = 1000;
  private checking = false;
  private verifiedUntil = 0;

  constructor(private readonly rpc: ProfileRPC, private readonly log: (event: string, details?: object) => void,
    private readonly debugLoopback: boolean, readonly port = 9876) {}

  reconcile(allowed: boolean) {
    if (!allowed) { this.stop(); return; }
    if (this.monitor) return;
    this.monitor = setInterval(() => { void this.refreshIngress(); }, 1000);
    this.monitor.unref();
    void this.refreshIngress();
  }

  private async refreshIngress() {
    if (!this.monitor || this.checking) return;
    const next = currentIngress(this.debugLoopback);
    if (sameIngress(next, this.ingress)) {
      if (!next || Date.now() < this.retryAt || this.listeners.size && (next.kind === "debug-loopback" || Date.now() + 8000 < this.verifiedUntil)) return;
    } else {
      this.closeListeners();
      this.retryAt = 0;
      this.retryDelay = 1000;
      this.verifiedUntil = 0;
    }
    this.ingress = next;
    if (!next) return;
    const monitor = this.monitor;
    this.checking = true;
    let approved: boolean;
    try { approved = await verifyIngress(next); }
    finally { this.checking = false; }
    if (monitor !== this.monitor || !sameIngress(next, currentIngress(this.debugLoopback))) return;
    if (!approved) {
      this.closeListeners();
      this.verifiedUntil = 0;
      this.retryAt = Date.now() + 30000;
      this.log("profileServer.ingressUnverified", { ingress: next.kind });
      return;
    }
    this.verifiedUntil = Date.now() + 30000;
    if (this.listeners.size) return;
    for (const address of next.addresses) this.listen(address, next);
  }

  private ingressVerified(ingress: ServerIngress) {
    return ingress.kind === "debug-loopback" || this.verifiedUntil > Date.now();
  }

  private listen(address: string, ingress: ServerIngress) {
    const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 10000 }, (_request, response) => {
      response.writeHead(404, { Connection: "close" }).end();
    });
    server.on("upgrade", (request, raw, head) => {
      const socket = raw as Socket;
      if (request.headers.origin !== undefined || !this.monitor || this.listeners.get(address) !== server || !sameIngress(ingress, this.ingress) || !this.ingressVerified(ingress) ||
        !acceptsIngress(ingress, socket, this.port) || !sameIngress(ingress, currentIngress(this.debugLoopback))) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (this.clients.size >= maximumClients) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      this.webSocket.handleUpgrade(request, socket, head, client => this.connect(client, socket, ingress));
    });
    server.on("error", error => {
      if (this.listeners.get(address) !== server) return;
      this.log("profileServer.listenFailed", { port: this.port, code: (error as NodeJS.ErrnoException).code });
      this.retryAt = Date.now() + this.retryDelay;
      this.retryDelay = Math.min(this.retryDelay * 2, 30000);
      this.closeListeners();
    });
    this.listeners.set(address, server);
    server.listen({ host: address, port: this.port, exclusive: true, ipv6Only: address.includes(":") }, () => {
      if (this.listeners.get(address) !== server) { server.close(); return; }
      this.retryDelay = 1000;
      this.log("profileServer.ready", { port: this.port, ingress: ingress.kind });
    });
  }

  private connect(socket: WebSocket, tcp: Socket, ingress: ServerIngress) {
    const client = { ingress, tcp, signal: new AbortController(), pending: 0 };
    this.clients.set(socket, client);
    socket.once("close", () => { client.signal.abort(); this.clients.delete(socket); });
    socket.on("error", () => socket.terminate());
    socket.on("message", data => {
      if (!this.admitted(client) || client.pending >= maximumRequests) {
        this.log("profileServer.requestRejected", { pending: client.pending });
        socket.terminate();
        return;
      }
      client.pending++;
      const bytes = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      void this.receive(socket, client, bytes).catch(() => socket.terminate()).finally(() => { client.pending--; });
    });
  }

  private admitted(client: Client) {
    return this.monitor && !client.signal.signal.aborted && sameIngress(client.ingress, this.ingress) && this.ingressVerified(client.ingress) &&
      sameIngress(client.ingress, currentIngress(this.debugLoopback)) && acceptsIngress(client.ingress, client.tcp, this.port);
  }

  private async receive(socket: WebSocket, client: Client, bytes: Exclude<RawData, ArrayBuffer | Buffer[]> | Uint8Array) {
    const reply = await this.rpc.handle(bytes, client.signal.signal,
      () => this.admitted(client) ? undefined : "Profile unavailable; reconnect before continuing.");
    if (reply === undefined || socket.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify(reply);
    if (Buffer.byteLength(payload) + socket.bufferedAmount > maximumMessage) { socket.terminate(); return; }
    socket.send(payload);
  }

  private closeListeners() {
    for (const [client, state] of this.clients) { state.signal.abort(); client.terminate(); }
    this.clients.clear();
    for (const listener of this.listeners.values()) {
      listener.close(() => {});
      listener.closeAllConnections();
    }
    this.listeners.clear();
  }

  stop() {
    if (this.monitor) clearInterval(this.monitor);
    this.monitor = undefined;
    this.ingress = undefined;
    this.retryAt = 0;
    this.retryDelay = 1000;
    this.verifiedUntil = 0;
    this.closeListeners();
  }
}
