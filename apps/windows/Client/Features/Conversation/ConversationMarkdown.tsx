import { createContext, useContext, Fragment, memo, useEffect, useId, useMemo, useState } from "react";
import DOMPurify from "dompurify";
import { Lexer, Parser, Renderer, type Token, type Tokens } from "marked";
import hljs from "highlight.js/lib/common";
import { ArrowUpRight, Clipboard, Play } from "lucide-react";
import type { Attachment, FilePreview } from "../../../Windows/Shared/contracts";
import { Icon } from "../../../Windows/Renderer/Icon";
import { call } from "../../OxClient";
import { useCopyFeedback } from "../../UI/CopyFeedback";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Chip } from "../../UI/Chip";
import { Button, IconButton, Modal, TextButton } from "../../UI/Surfaces";
import { Canvas } from "../Files/CanvasViews";
import { FileCardView, fileCardFormat, fileCardSymbols } from "../Files/FileCardView";
import { ZoomableImage } from "../Files/FileScreen";
import { parseDiff, supportsDiff } from "../../../Platform/Models/DiffDocument";
import { ConversationMapView } from "./ConversationMapView";
import { DiffCodeBlockBody } from "./DiffCodeBlockBody";
import { ImageWidgetView } from "./ImageWidgetView";
import { messageFilePath } from "../../../Windows/Shared/files";
import { appLocale, t } from "../../../Windows/Renderer/L10n";

export type OpenFile = (path: string, attachment?: Attachment) => void;

export const ConversationFileResolver = createContext<{ conversation?: string; revision: number; profile?: string }>({ revision: 0 });

export function external(value: string) { return /^https?:\/\//i.test(value); }

function Diagram({ text }: { text: string }) {
  const id = useId().replace(/[^a-z\d]/gi, "");
  const [value, setValue] = useState<string>();
  const [zoomed, setZoomed] = useState(false);
  const [copied, copy] = useCopyFeedback(() => {});
  useEffect(() => {
    let valid = true;
    void import("mermaid").then(({ default: mermaid }) => {
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true,
        theme: document.documentElement.dataset.theme === "dark" ? "dark" : "neutral", htmlLabels: false, flowchart: { htmlLabels: false } });
      return mermaid.render("diagram" + id, text);
    }).then(({ svg }) => { if (valid) setValue(DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } })); }, () => { if (valid) setValue(undefined); });
    return () => { valid = false; };
  }, [text, id]);
  if (!value) return <Code text={text} lang="mermaid" />;
  return <>
    <button type="button" className="diagram" aria-label={t("Open diagram")} title={t("Open diagram")} data-testid="conversation.message.diagram" onClick={() => setZoomed(true)} dangerouslySetInnerHTML={{ __html: value }} />
    {zoomed && <Modal className="right" data-mode="overlay" data-panel="true" data-size="large" aria-label={t("Diagram")} onDismiss={() => setZoomed(false)}>
      <div className="panel-head">
        <Button data-testid="conversation.message.diagramClose" onClick={() => setZoomed(false)}>{t("Close")}</Button><b>{t("Diagram")}</b>
        <span className="spacer" />
        <IconButton label={copied ? t("Copied") : t("Copy code")} data-testid="conversation.message.diagramCopy" onClick={() => copy(text)}>{copied ? <Icon name="check" size={15} /> : <Clipboard size={15} />}</IconButton>
      </div>
      <div className="panel-body"><ZoomableImage url={diagramImage(value)} name="Diagram" /></div>
    </Modal>}
  </>;
}

function diagramImage(source: string) {
  const svg = new DOMParser().parseFromString(source, "text/html").querySelector("svg")!;
  const { width, height } = svg.viewBox.baseVal;
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.style.maxWidth = "";
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
}

function Code({ text: raw, lang }: { text: string; lang?: string }) {
  const text = raw.replace(/\n+$/, "");
  const [copied, copy] = useCopyFeedback(() => {});
  const diff = useMemo(() => supportsDiff(lang) ? parseDiff(text) : undefined, [lang, text]);
  const highlight = lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value : undefined;
  return <div className="code-block"><header><span className="mono">{diff ? t("Diff") : lang || t("Code")}</span>{!!diff?.files.length && <small>{diff.files.length === 1 ? t("1 file") : t("%lld files", diff.files.length)}</small>}<IconButton label={copied ? t("Copied") : t("Copy code")} onClick={() => copy(text)}>{copied ? <Icon name="check" size={15} /> : <Clipboard size={15} />}</IconButton></header>
    {diff ? <DiffCodeBlockBody document={diff} testID="conversation.message.diff" /> : <pre>{highlight ? <code dangerouslySetInnerHTML={{ __html: highlight }} /> : <code>{text}</code>}</pre>}</div>;
}

type Resolution = { kind: "loading" } | { kind: "found"; content: FilePreview } | { kind: "removed" };

function InlineFile({ path, name, open }: { path: string; name: string; open: OpenFile }) {
  const { conversation, revision, profile } = useContext(ConversationFileResolver);
  const location = messageFilePath(path, conversation);
  const [resolution, setResolution] = useState<Resolution>({ kind: "loading" });
  useEffect(() => setResolution({ kind: "loading" }), [location]);
  useEffect(() => {
    let current = true;
    void call("fileRead", { path: location, profile, excerpt: true }).then(content => { if (current) setResolution({ kind: "found", content }); }, () => { if (current) setResolution({ kind: "removed" }); });
    return () => { current = false; };
  }, [location, profile, resolution.kind === "removed" ? revision : undefined]);
  const fileName = path.split("/").at(-1)!;
  if (resolution.kind === "loading") return /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i.test(fileName)
    ? <div className="image-placeholder" role="status" aria-label={t("Loading image")}><Cells size={16} animated /></div> : <div className="inline-file-wait" data-card={/\.(?:md|markdown|txt|log|json|csv|tsv|pdf|xlsx?|ods|mp3|m4a|wav)$/i.test(fileName) || undefined} aria-hidden="true" />;
  if (resolution.kind === "removed") {
    const Glyph = fileCardSymbols[fileCardFormat({ name: fileName, path, kind: "file", size: 0 })];
    return <span className="inline-file-removed" role="img" aria-label={t("%@, deleted file", fileName)} data-testid={"conversation.message.file." + fileName}><Glyph size={18} aria-hidden /><s>{fileName}</s></span>;
  }
  const { content } = resolution;
  const url = content.url;
  if (url && content.mime.startsWith("image/")) return <button type="button" className="inline-image" onClick={() => open(path)}><img src={url} alt={name} onLoad={({ currentTarget }) => { if (!currentTarget.clientWidth) currentTarget.dataset.unsized = ""; }} /></button>;
  if (url && content.mime.startsWith("video/")) return <figure className="inline-video"><video src={url} controls preload="metadata" /><figcaption>{name}</figcaption></figure>;
  if (url && content.mime === "text/html") return <figure className="inline-canvas"><Canvas url={url} name={name} /><figcaption><TextButton onClick={() => open(path)}>{name}<ArrowUpRight size={14} /></TextButton></figcaption></figure>;
  return <button type="button" className="file-card-button" data-testid={"conversation.message.file." + path} aria-description={t("Opens %@", fileName)} onClick={() => open(path)}>
    <FileCardView file={{ name: fileName, path: location, kind: "file", size: 0, mime: content.mime }} footer="name" profile={profile} preview={content} />
  </button>;
}

const pictures = (token: Token) => {
  if (token.type !== "paragraph") return [];
  const parts = ((token as Tokens.Paragraph).tokens).filter(part => part.type !== "br" && part.raw.trim());
  return parts.every(part => part.type === "image" && (external(part.href) ? !remoteVideo(part.href) && part.href.startsWith("https:") : /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(part.href))) ? parts as Tokens.Image[] : [];
};

type Piece = { kind: "pictures"; images: Tokens.Image[] } | { kind: "token"; token: Token };
function pieces(tokens: Token[]) {
  const result: Piece[] = [];
  for (const token of tokens) {
    if (token.type === "space") continue;
    const images = pictures(token);
    const last = result.at(-1);
    if (!images.length) result.push({ kind: "token", token });
    else if (last?.kind === "pictures") last.images.push(...images);
    else result.push({ kind: "pictures", images });
  }
  return result;
}

const remoteVideo = (href: string) => {
  const url = URL.parse(href);
  return url?.protocol === "https:" && /\.(mp4|mov|m4v|webm)$/i.test(url.pathname) ? url : undefined;
};

function RemoteVideo({ url, name, onError }: { url: URL; name: string; onError: (error: unknown) => void }) {
  const [state, setState] = useState<"idle" | "playing" | "failed">("idle");
  const browse = () => void call("openExternal", { url: url.href }).catch(onError);
  return <figure className="inline-video">
    {state === "playing" ? <video src={url.href} controls autoPlay onError={() => setState("failed")} />
      : <button type="button" className="inline-video-poster" aria-label={state === "idle" ? t("Play %@", name) : t("Open %@ in browser", name)} onClick={state === "idle" ? () => setState("playing") : browse}>
        {state === "idle" ? <Play size={26} /> : <ArrowUpRight size={22} />}<span>{state === "idle" ? url.host : t("Can't play here. Open in browser")}</span></button>}
    <figcaption><TextButton onClick={browse}>{name}<ArrowUpRight size={14} /></TextButton></figcaption>
  </figure>;
}

const closedFence = (code: Tokens.Code) => /\n *(?:`{3,}|~{3,})\s*$/.test(code.raw);
const filePath = (href: string) => { try { return decodeURI(href); } catch { return href; } };

type MarkdownProps = { text: string; onFile: OpenFile; onError: (error: unknown) => void };

const MarkdownBody = memo(function Markdown({ text, onFile, onError }: MarkdownProps & { language: string }) {
  const tokens = useMemo(() => Lexer.lex(text, { gfm: true }), [text]);
  const renderer = new Renderer();
  const renderLink = renderer.link;
  let insideLink = false;
  renderer.link = function (link) {
    const wasInside = insideLink;
    insideLink = true;
    try { return renderLink.call(this, link); }
    finally { insideLink = wasInside; }
  };
  renderer.image = function ({ href, text, title, raw }) {
    const label = { type: "text" as const, text: text || href, raw: text || href };
    return insideLink ? this.text(label) : this.link({ type: "link", href, text, title, raw, tokens: [label] });
  };
  const open = (path: string) => onFile(decodeURI(path));
  return <div className="markdown" onClick={event => {
    const target = (event.target as Element).closest("a");
    if (!target) return;
    const path = target.getAttribute("href");
    if (!path) return;
    event.preventDefault();
    if (external(path)) void call("openExternal", { url: path }).catch(onError);
    else if (/^(?:ox-file|file|javascript|data):/i.test(path)) return;
    else { try { open(path); } catch { onError(new Error(t("The file link is invalid"))); } }
  }}>
    {pieces(tokens).map((piece, index) => {
      if (piece.kind === "pictures") {
        const images = piece.images.map((image, at) => {
          const name = image.text || image.href.split("/").at(-1)!;
          return external(image.href) ? <ImageWidgetView key={at} address={image.href} name={name} onError={onError} /> : <InlineFile key={at} path={filePath(image.href)} name={name} open={onFile} />;
        });
        return images.length > 1 ? <div className="image-grid" key={index}>{images}</div> : <Fragment key={index}>{images}</Fragment>;
      }
      const { token } = piece;
      if (token.type === "code") {
        const code = token as Tokens.Code;
        const plain = <Code key={index} text={code.text} lang={code.lang} />;
        if (code.lang === "map" && closedFence(code)) return <ConversationMapView key={index} source={code.text} testID="conversation.message" fallback={plain} onError={onError} />;
        return code.lang === "mermaid" ? <Diagram key={index} text={code.text} /> : plain;
      }
      if (token.type === "paragraph") {
        const paragraph = token as Tokens.Paragraph;
        const values = paragraph.tokens;
        if (values.length === 1 && values[0]?.type === "image") {
          const image = values[0] as Tokens.Image;
          const video = remoteVideo(image.href);
          if (video) return <RemoteVideo key={index} url={video} name={image.text || video.pathname.split("/").at(-1)!} onError={onError} />;
          if (external(image.href)) return <Chip className="file-card" key={index} onClick={() => void call("openExternal", { url: image.href }).catch(onError)}><ArrowUpRight size={16} />{image.text || image.href}</Chip>;
          if (!/^[a-z][a-z\d+.-]*:/i.test(image.href)) {
            try { return <InlineFile key={index} path={decodeURI(image.href)} name={image.text || image.href} open={onFile} />; } catch {}
          }
        }
      }
      const html = DOMPurify.sanitize(Parser.parse([token], { gfm: true, renderer }), { USE_PROFILES: { html: true },
        FORBID_TAGS: ["style", "img", "form", "input", "button", "video", "audio"], FORBID_ATTR: ["style", "target"] });
      return <div className="markdown-block" key={index} dangerouslySetInnerHTML={{ __html: html }} />;
    })}
  </div>;
});

export const Markdown = (props: MarkdownProps) => <MarkdownBody {...props} language={appLocale()} />;
