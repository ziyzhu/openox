import { ChartNoAxesColumn, ChevronRight } from "lucide-react";
import type { ContextPart, UsageTally } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { Empty, Group, Row, useLoad, wait, type Failure } from "../../UI/SettingsComponents";
import { t } from "../../../Windows/Renderer/L10n";

function partTitle(id: ContextPart["id"]) {
  switch (id) {
    case "system": return t("System prompt");
    case "tools": return t("Tool definitions");
    case "user": return t("Your messages");
    case "assistant": return t("Replies");
    case "thinking": return t("Thinking");
    case "toolResults": return t("Tool results");
    case "attachments": return t("Images");
    case "summary": return t("Summary of earlier");
  }
}

const tokens = (value: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 }).format(value);
const percent = (value: number) => Math.round(value * 100) + "%";
export const usageLabel = (fill?: { used: number; limit: number }) => fill ? t("Usage · %@", percent(Math.min(1, fill.used / fill.limit))) : t("Usage");

function cost({ cost, costed, calls, unreported }: UsageTally) {
  if (!costed) return "—";
  return (costed === calls - unreported ? "≈ $" : "≥ $") + cost.toFixed(cost < 1 ? 3 : 2);
}

function calls(tally: UsageTally) {
  return [tally.calls.toLocaleString("en-US"), ...tally.failed ? [t("%lld failed", tally.failed)] : [], ...tally.unreported ? [t("%lld unreported", tally.unreported)] : []].join(" · ");
}

const sectionName = (label: string) => label.charAt(0).toUpperCase() + label.slice(1).replaceAll("_", " ");
const value = (text: string) => <span className="usage-value">{text}</span>;

export function ConversationUsagePanel({ id, agentName, onError }: { id: string; agentName?: string; onError: Failure }) {
  const [usage] = useLoad(() => call("conversationUsage", { id }), [id], onError);
  if (!usage) return wait;
  const { total, fill, layout, models, summarized } = usage;
  if (!total.calls) return <Empty text={t("No model calls yet.")} />;
  if (total.calls === total.unreported) return <Empty text={t("%@ didn't report usage for this conversation.", agentName ?? t("This PC"))} />;
  const size = Math.max(fill?.limit ?? 0, layout.reduce((sum, part) => sum + part.tokens, 0), 1);
  return <>
    {!!fill && <Group title={t("Context")}><div className="usage-context" data-testid="usage.context">
      <div className="usage-bar" role="progressbar" aria-label={t("Context used")} aria-valuenow={Math.round(Math.min(1, fill.used / fill.limit) * 100)}>
        {layout.map(part => <span key={part.id} data-part={part.id} style={{ width: part.tokens / size * 100 + "%" }} />)}
      </div>
      <p className="picker-help">{tokens(fill.used)} / {tokens(fill.limit)} · {percent(Math.min(1, fill.used / fill.limit))}</p>
    </div></Group>}
    {layout.length ? <Group title={t("What's in context")} footer={t("Estimated from text length.")}>
      {layout.map(part => {
        const line = <><span className="usage-dot" data-part={part.id} /><span><b>{partTitle(part.id)}</b></span>{value(tokens(part.tokens))}</>;
        return part.parts?.length ? <details className="usage-part" key={part.id}>
          <summary className="provider-row">{line}<ChevronRight className="row-chevron" size={17} aria-hidden="true" /></summary>
          {part.parts.map((item, index) => <p className="usage-item" key={index}><span className="ellipsis" title={item.label}>{part.id === "system" ? sectionName(item.label) : item.label}</span>{value(tokens(item.tokens))}</p>)}
        </details> : <div className="provider-row" data-static="true" key={part.id}>{line}<span className="usage-spacer" /></div>;
      })}
    </Group> : <Empty text={t("Context breakdown isn't available for this conversation yet.")} />}
    <Group title={t("This conversation")}>
      <Row text={t("Input")} right={value(tokens(total.input))} />
      <Row text={t("Cached")} right={value(total.input ? `${tokens(total.cached)} · ${percent(total.cached / total.input)}` : "—")} />
      <Row text={t("Cache writes")} right={value(tokens(total.cacheWrites))} />
      <Row text={t("Output")} right={value(tokens(total.output))} />
      <Row text={t("Cost")} right={value(cost(total))} />
      <Row text={t("Model calls")} right={value(calls(total))} />
      {summarized > 0 && <Row text={t("Summarized")} right={value(String(summarized))} />}
    </Group>
    {models.length > 1 && <Group title={t("By model")}>{models.map(({ name, tally }) => <Row key={name} text={name}
      right={value(tally.costed ? t("%@ in · %@ out · %@", tokens(tally.input), tokens(tally.output), cost(tally)) : t("%@ in · %@ out", tokens(tally.input), tokens(tally.output)))} />)}</Group>}
  </>;
}

export const UsageIcon = ChartNoAxesColumn;
