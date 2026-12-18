import { readFileSync } from "node:fs";
import { join } from "node:path";
import { validateAgainstSchema } from "@openox/protocol/manifest";
import serviceContracts from "../../../../packages/agent/src/functions/service/contracts.json" with { type: "json" };

const sdkSource = readFileSync(join(__dirname, "canvas-sdk.js"), "utf8");
const canvasFunctions = ["ox.service.list", "ox.service.inspect", "ox.service.invoke", "ox.service.validate", "ox.service.create", "ox.service.update", "ox.service.delete"] as const;
const canvasFind = { description: "Find a service by name or domain.", inputSchema: { ...serviceContracts["ox.service.list"].inputSchema,
  properties: { ...serviceContracts["ox.service.list"].inputSchema.properties, query: { type: "string", maxLength: 500 } } } };
const schemas = Object.fromEntries([...canvasFunctions.map(name => [name, serviceContracts[name]] as const), ["ox.service.find", canvasFind] as const]);
const canvasInvoke = serviceContracts["ox.service.invoke"];
schemas["ox.service.invoke"] = { ...canvasInvoke, inputSchema: { ...canvasInvoke.inputSchema, properties: {
  ...canvasInvoke.inputSchema.properties, pageUrl: { type: "string" },
} } } as typeof canvasInvoke;
const help = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, JSON.stringify(schema)]));
const mapElement = `
    class OxMap extends HTMLElement {
      connectedCallback() {
        if (this.dataset.loading) return;
        this.dataset.loading = "true";
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => this.draw(), { once: true });
        else this.draw();
      }
      draw() {
        const coordinate = value => value === null || value.trim() === "" ? NaN : Number(value);
        const place = node => ({ latitude: coordinate(node.getAttribute("latitude")), longitude: coordinate(node.getAttribute("longitude")), label: (node.getAttribute("label") || "").slice(0, 80) });
        const valid = value => Math.abs(value.latitude) <= 90 && Math.abs(value.longitude) <= 180;
        const center = place(this);
        if (!valid(center)) { this.textContent = "Map unavailable"; return; }
        const radius = Math.min(Math.max(Number(this.getAttribute("radius") || 2000) || 2000, 100), 1000000);
        const markers = Array.from(this.querySelectorAll("ox-marker")).slice(0, 50).map(place).filter(valid);
        const add = (parent, name, attributes) => {
          const node = document.createElementNS("http://www.w3.org/2000/svg", name);
          for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
          return parent.appendChild(node);
        };
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 1200 720");
        svg.setAttribute("role", "img");
        svg.setAttribute("aria-label", this.getAttribute("aria-label") || "Map");
        svg.style.cssText = "display:block;width:100%;height:auto;border-radius:18px;background:light-dark(#eeeee8,#161816);font:600 26px system-ui";
        const line = "stroke:light-dark(#d0d1c7,#3a3f3a);stroke-width:2";
        for (let x = 60; x < 1200; x += 60) add(svg, "line", { x1: x, x2: x, y1: 0, y2: 720, style: line });
        for (let y = 60; y < 720; y += 60) add(svg, "line", { x1: 0, x2: 1200, y1: y, y2: y, style: line });
        const scale = 360 / radius;
        for (const marker of markers) {
          const x = 600 + (marker.longitude - center.longitude) * 111320 * Math.cos(center.latitude * Math.PI / 180) * scale;
          const y = 360 - (marker.latitude - center.latitude) * 111320 * scale;
          if (x < -20 || x > 1220 || y < -20 || y > 740) continue;
          add(svg, "circle", { cx: x, cy: y, r: 14, fill: "#ffa500", stroke: "#ffffff", "stroke-width": 4 });
          const anchor = x < 200 ? "start" : x > 1000 ? "end" : "middle";
          add(svg, "text", { x, y: y > 660 ? y - 26 : y + 46, "text-anchor": anchor, style: "fill:light-dark(#1d211e,#e6e9e5);stroke:light-dark(#eeeee8,#161816);stroke-width:6;paint-order:stroke" }).textContent = marker.label;
        }
        this.replaceChildren(svg);
        this.style.display = "block";
      }
    }
    customElements.define("ox-map", OxMap);`;
function script(token: string, source: string) {
  const catalog = JSON.stringify({ schemas: schemas, help: help }).replaceAll("<", "\\u003c");
  const shim = `<script>${sdkSource}
    (() => {
      const token = ${JSON.stringify(token)};
      const pending = new Map();
      addEventListener("message", event => {
        if (event.source !== parent || event.data?.token !== token || event.data?.type !== "ox-canvas-response") return;
        const client = pending.get(event.data.id);
        if (client) { pending.delete(event.data.id); clearTimeout(client.timer); client.resolve(event.data); }
      });
      const send = request => new Promise(resolve => {
        if (pending.size >= 4) { resolve({ ok: false, error: "Too many calls are pending" }); return; }
        const id = crypto.randomUUID();
        const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: "Host response was not received" }); }, 90000);
        pending.set(id, { resolve, timer });
        parent.postMessage({ ...request, token, id, type: "ox-canvas-request" }, "*");
      });
      const sdk = __oxCreateCanvasSDK(${catalog}, send);
      delete globalThis.__oxCreateCanvasSDK;
      Object.defineProperty(globalThis, "ox", { value: sdk });
${mapElement}
    })();
  <\/script>`;
  const match = /<head(?:\s[^<>]*)?>/i.exec(source);
  if (match?.index !== undefined) {
    const start = match.index + match[0].length;
    return source.slice(0, start) + shim + source.slice(start);
  }
  const stub = /^\s*<!doctype[^>]*>/i.exec(source);
  return stub ? source.slice(0, stub[0].length) + shim + source.slice(stub[0].length) : shim + source;
}


export const CanvasServiceCatalog = {
  functions: Object.keys(schemas),
  validate(name: string, args: unknown) {
    const schema = Object.hasOwn(schemas, name) ? schemas[name] : undefined;
    if (!schema) throw new Error("Canvas capability expired");
    const validation = validateAgainstSchema(schema.inputSchema, args);
    if (!validation.ok) throw new Error(validation.errors.join("\n"));
  },
  script,
};
