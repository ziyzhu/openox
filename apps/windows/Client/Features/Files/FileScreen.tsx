import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { FileQuestion, Minus, Plus } from "lucide-react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { wait } from "../../UI/SettingsComponents";
import { IconButton, TextButton } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

const maximumZoom = 8;
const doubleTapZoom = 3;
const maximumPagePixels = 16_000_000;
type Size = { width: number; height: number };
type Anchor = { x: number; y: number; left: number; top: number };

function Zoomable({ name, children }: { name: string; children: (zoom: number, bounds?: Size) => ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState<Size>();
  const [zoom, setZoom] = useState(1);
  const anchor = useRef<Anchor>(undefined);
  const drag = useRef<{ x: number; y: number }>(undefined);
  useEffect(() => {
    const element = frame.current!;
    const observer = new ResizeObserver(() => setBounds({ width: element.offsetWidth, height: element.offsetHeight }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const change = (next: number, point?: { clientX: number; clientY: number }) => {
    const element = frame.current!;
    const box = element.getBoundingClientRect();
    const left = point ? point.clientX - box.left : box.width / 2;
    const top = point ? point.clientY - box.top : box.height / 2;
    anchor.current = { x: (element.scrollLeft + left) / element.scrollWidth, y: (element.scrollTop + top) / element.scrollHeight, left, top };
    setZoom(Math.min(maximumZoom, Math.max(1, next)));
  };
  const changeNow = useRef(change);
  changeNow.current = change;
  const zoomNow = useRef(zoom);
  zoomNow.current = zoom;
  useEffect(() => {
    const element = frame.current!;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      changeNow.current(zoomNow.current * Math.exp(-event.deltaY / 300), event);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);
  useLayoutEffect(() => {
    const held = anchor.current, element = frame.current;
    if (!held || !element) return;
    anchor.current = undefined;
    element.scrollLeft = held.x * element.scrollWidth - held.left;
    element.scrollTop = held.y * element.scrollHeight - held.top;
  }, [zoom]);
  const move = (event: PointerEvent) => {
    if (!drag.current) return;
    frame.current!.scrollBy(drag.current.x - event.clientX, drag.current.y - event.clientY);
    drag.current = { x: event.clientX, y: event.clientY };
  };
  const release = () => { drag.current = undefined; };
  return <div className="zoomable">
    <div className="zoomable-frame" ref={frame} data-zoomed={zoom > 1 || undefined} tabIndex={0} aria-label={name} data-testid="files.preview.ready"
      onDoubleClick={event => change(zoom > 1 ? 1 : doubleTapZoom, event)}
      onPointerDown={event => { if (zoom > 1 && event.button === 0) { drag.current = { x: event.clientX, y: event.clientY }; event.currentTarget.setPointerCapture(event.pointerId); } }}
      onPointerMove={move} onPointerUp={release} onPointerCancel={release}>
      {children(zoom, bounds)}
    </div>
    <div className="zoomable-controls" role="group" aria-label={t("Zoom")}>
      <IconButton label={t("Zoom out")} disabled={zoom <= 1} onClick={() => change(zoom / 1.5)}><Minus size={15} /></IconButton>
      <TextButton aria-label={t("Fit to window")} title={t("Fit to window")} data-testid="files.preview.zoom" onClick={() => change(1)}>{Math.round(zoom * 100)}%</TextButton>
      <IconButton label={t("Zoom in")} disabled={zoom >= maximumZoom} onClick={() => change(zoom * 1.5)}><Plus size={15} /></IconButton>
    </div>
  </div>;
}

export function ZoomableImage({ url, name }: { url: string; name: string }) {
  const [natural, setNatural] = useState<Size>();
  return <Zoomable name={name}>{(zoom, bounds) => {
    const fit = natural && bounds ? Math.min(bounds.width / natural.width, bounds.height / natural.height) : 0;
    return <img src={url} alt={name} draggable={false} data-ready={fit > 0 || undefined} style={natural && { width: natural.width * fit * zoom, height: natural.height * fit * zoom }}
      onLoad={event => setNatural({ width: event.currentTarget.naturalWidth || 1, height: event.currentTarget.naturalHeight || 1 })} />;
  }}</Zoomable>;
}

type PDFPreview = { state: "loading" } | { state: "unavailable" } | { state: "ready"; pages: { page: PDFPageProxy; size: Size }[] };
const library = "/pdfjs/";

async function loadPDF(url: string) {
  const { getDocument, GlobalWorkerOptions } = await import(library + "pdf.mjs") as typeof import("pdfjs-dist/legacy/build/pdf.mjs");
  GlobalWorkerOptions.workerSrc = library + "pdf.worker.mjs";
  const response = await fetch(url);
  if (!response.ok) throw new Error("File unavailable");
  const base = new URL(library, location.href).href;
  return getDocument({ data: await response.arrayBuffer(), cMapUrl: base + "cmaps/", standardFontDataUrl: base + "standard_fonts/", wasmUrl: base + "wasm/", useWasm: false });
}

export async function pdfThumbnail(url: string, size: number) {
  const task = await loadPDF(url);
  try {
    const page = await (await task.promise).getPage(1);
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: size / Math.min(width, height) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally { void task.destroy(); }
}

export async function pdfCover(url: string, width: number, height: number) {
  const task = await loadPDF(url);
  try {
    const document = await task.promise;
    const page = await document.getPage(1);
    const size = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(width / size.width, height / size.height) });
    const canvas = globalThis.document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    return { image: canvas.toDataURL("image/jpeg", 0.85), pages: document.numPages };
  } finally { void task.destroy(); }
}

async function pdfPages(document: PDFDocumentProxy) {
  return Promise.all(Array.from({ length: document.numPages }, async (_, index) => {
    const page = await document.getPage(index + 1);
    const { width, height } = page.getViewport({ scale: 1 });
    return { page, size: { width, height } };
  }));
}

export function ZoomablePDF({ url, name }: { url: string; name: string }) {
  const [preview, setPreview] = useState<PDFPreview>({ state: "loading" });
  useEffect(() => {
    let live = true;
    const loading = loadPDF(url);
    setPreview({ state: "loading" });
    void loading.then(async task => pdfPages(await task.promise)).then(pages => { if (live) setPreview({ state: "ready", pages }); },
      () => { if (live) setPreview({ state: "unavailable" }); });
    return () => { live = false; void loading.then(task => task.destroy(), () => undefined); };
  }, [url]);
  if (preview.state === "loading") return <div data-testid="files.preview.loading">{wait}</div>;
  if (preview.state === "unavailable") return <div className="file-fallback" role="alert"><FileQuestion size={34} /><p>{t("File unavailable")}</p><p>{name}</p></div>;
  const widest = Math.max(...preview.pages.map(({ size }) => size.width));
  return <Zoomable name={name}>{(zoom, bounds) => bounds && <div className="pdf-pages">
    {preview.pages.map(({ page, size }) => <PDFPage key={page.pageNumber} page={page} size={size} scale={bounds.width / widest * zoom} />)}
  </div>}</Zoomable>;
}

function PDFPage({ page, size, scale }: { page: PDFPageProxy; size: Size; scale: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)), { rootMargin: "600px" });
    observer.observe(canvas.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    const element = canvas.current!;
    const pixels = Math.min(scale * devicePixelRatio, Math.sqrt(maximumPagePixels / (size.width * size.height)));
    const viewport = page.getViewport({ scale: pixels });
    const target = document.createElement("canvas");
    target.width = Math.ceil(viewport.width);
    target.height = Math.ceil(viewport.height);
    const drawing = page.render({ canvas: target, viewport });
    void drawing.promise.then(() => {
      element.width = target.width;
      element.height = target.height;
      element.getContext("2d")!.drawImage(target, 0, 0);
      element.dataset.ready = "true";
    }, () => undefined);
    return () => drawing.cancel();
  }, [page, size, scale, visible]);
  return <canvas ref={canvas} role="img" aria-label={t("Page %lld", page.pageNumber)} style={{ width: size.width * scale, height: size.height * scale }} />;
}
