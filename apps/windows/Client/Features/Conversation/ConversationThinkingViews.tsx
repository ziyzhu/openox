import { useEffect, useState } from "react";
import { BookOpen, FileText, Globe2, MessageCircle, Package } from "lucide-react";
import type { Step, StepDetail, StepSource } from "../../../Windows/Shared/contracts";
import { Icon } from "../../../Windows/Renderer/Icon";
import { call } from "../../OxClient";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { Chip } from "../../UI/Chip";
import { OxActionIcon, iconKind } from "../Library/LibraryDestinationIcon";
import { ServiceAvatar } from "../Services/ServiceAvatar";
import { t } from "../../../Windows/Renderer/L10n";

export type Sources = {
  services: Record<string, string>; icons: Record<string, string | undefined>; conversations: readonly { id: string; title: string }[];
  open: (source: StepSource) => void;
};

const glyphs = { file: FileText, skill: BookOpen, repository: Package, conversation: MessageCircle, web: Globe2 };
const sourceID = (source: StepSource) => source.kind + ":" + source.value;
const servicesNamed = (names: Record<string, string>, value: string) => value in names ? value : Object.keys(names).find(id => id.endsWith(":" + value));

export const uniqueSources = (steps: readonly Step[]) => {
  const seen = new Map<string, { source: StepSource; step: string }>();
  for (const step of steps) for (const source of step.sources ?? []) {
    const id = sourceID(source);
    const earlier = seen.get(id);
    if (!earlier || source.changed && !earlier.source.changed) seen.set(id, { source, step: step.id });
  }
  return [...seen.values()];
};

function sourceLabel(source: StepSource, sources: Sources) {
  const { kind, value, label } = source;
  switch (kind) {
    case "file": return value.split("/").at(-1) || value;
    case "skill": return "/" + value;
    case "web": return label || URL.parse(value)?.host || value;
    case "conversation": return sources.conversations.find(item => item.id === value)?.title ?? label ?? t("Conversation");
    case "repository": return label ?? value;
    case "results": return value;
    case "service": {
      const id = servicesNamed(sources.services, value);
      return id ? sources.services[id]! : value.replace(/^(?:web|api|mcp|device):/, "");
    }
  }
}

function SourceChip({ source, sources, testID, onResults }: { source: StepSource; sources: Sources; testID: string; onResults: () => void }) {
  const label = sourceLabel(source, sources);
  const service = source.kind === "service" ? servicesNamed(sources.services, source.value) : undefined;
  const Glyph = source.kind === "service" || source.kind === "results" ? undefined : glyphs[source.kind];
  const unavailable = source.kind === "service" && !service;
  return <Chip className="source-chip" data-changed={source.changed} title={source.kind === "file" || source.kind === "web" ? source.value : label} data-testid={testID}
    onClick={() => source.kind === "results" || unavailable ? onResults() : sources.open(service ? { ...source, value: service } : source)}>
    {source.kind === "service" && <ServiceAvatar icon={service && sources.icons[service]} size={16} id={service} />}
    {Glyph && <Glyph size={14} aria-hidden="true" />}
    <span className="ellipsis">{label}</span>
  </Chip>;
}

export function SourceChipList({ items, sources, testID, onResults }: {
  items: { source: StepSource; step: string }[]; sources: Sources; testID: string; onResults: (step: string) => void;
}) {
  return !!items.length && <div className="source-chips">{items.map(({ source, step }) => <SourceChip key={sourceID(source)} source={source} sources={sources}
    testID={testID + ".source." + sourceID(source)} onResults={() => onResults(step)} />)}</div>;
}

function Preview({ title, value, shortened, missing, testID }: { title: string; value?: string; shortened?: boolean; missing: string; testID: string }) {
  const lines = value?.split("\n") ?? [];
  const clamped = lines.slice(0, 60).join("\n").slice(0, 4000);
  return <section>
    <h4>{shortened ? t("%@ preview", title) : title}</h4>
    {shortened && <p data-testid="conversation.invocation.previewNotice">{t("This value was shortened or omitted. Its complete contents were not saved.")}</p>}
    {value === undefined ? <p>{shortened ? missing : t("Empty")}</p> : <pre className="step-output" data-testid={testID}>{clamped === value ? value : clamped + "\n…"}</pre>}
  </section>;
}

function InvocationDetail({ id, value }: { id: string; value: StepDetail }) {
  return <div className="step-detail">
    <code data-testid="conversation.invocation.function">{value.name}</code>
    <Preview title={t("Input")} value={value.input} shortened={value.inputShortened} missing={t("Input not retained.")} testID={`invocation.${id}.input`} />
    {value.state === "running" ? <section><h4>{t("Output")}</h4><p className="step-running"><Cells size={12} animated />{t("Running…")}</p></section>
      : value.state === "failed" ? <Preview title={t("Output")} value={value.error} shortened={value.outputShortened} missing={t("Result not retained.")} testID={`invocation.${id}.error`} />
        : <Preview title={t("Output")} value={value.output} shortened={value.outputShortened} missing={t("Result not retained.")} testID={`invocation.${id}.output`} />}
  </div>;
}

export function InvocationRow({ step, conversation, sources, open, stopped, onToggle, onError }: {
  step: Step; conversation: string; sources: Sources; open: boolean; stopped: boolean; onToggle: (id: string) => void; onError: (error: unknown) => void;
}) {
  const [detail, setDetail] = useState<StepDetail>();
  useEffect(() => {
    if (!open) return;
    let current = true;
    void call("stepDetail", { conversation, step: step.id }).then(value => { if (current && value) setDetail(value); }, onError);
    return () => { current = false; };
  }, [open, conversation, step.id, step.state, onError]);
  return <>
    <details className="step-row" open={open && !!detail} data-step={step.id} data-testid={"conversation.step." + iconKind(step.name)}>
      <summary onClick={event => { event.preventDefault(); onToggle(step.id); }}>
        <span className="step-dot" data-tone={step.state === "failed" && !stopped ? "err" : "idle"} title={step.state === "failed" ? stopped ? t("Cancelled") : t("Failed") : undefined}>
          {step.state === "running" ? <Cells size={12} animated /> : <OxActionIcon action={step.name} size={14} />}</span>
        <span className="ellipsis">{step.purpose}</span><Icon name="chevronDown" size={14} />
      </summary>
      {detail && <InvocationDetail id={step.id} value={detail} />}
    </details>
    <SourceChipList items={(step.sources ?? []).map(source => ({ source, step: step.id }))} sources={sources} testID={"conversation.step." + step.id} onResults={onToggle} />
  </>;
}
