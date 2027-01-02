import { useEffect, useState } from "react";
import { ImageOff } from "lucide-react";
import type { FileItem, Message, Shoveler, ShovelerCard } from "../../../Windows/Shared/contracts";
import { call } from "../../OxClient";
import { Cells } from "../../UI/CellularAutomatonLoader";
import { FileCardView } from "../Files/FileCardView";
import { t } from "../../../Windows/Renderer/L10n";

export const shovelerOf = (message: Message): Shoveler | undefined => message.shoveler;

function ShovelerImage({ address }: { address: string }) {
  const [state, setState] = useState<{ kind: "loading" } | { kind: "ready"; url: string } | { kind: "failed" }>({ kind: "loading" });
  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    void call("imageLoad", { url: address }).then(url => { if (current) setState({ kind: "ready", url }); }, () => { if (current) setState({ kind: "failed" }); });
    return () => { current = false; };
  }, [address]);
  return <div className="shoveler-image" aria-hidden="true" data-state={state.kind}>
    {state.kind === "ready" ? <img src={state.url} alt="" /> : state.kind === "failed" ? <ImageOff size={20} /> : <Cells size={16} animated />}
  </div>;
}

function ShovelerBadge({ badge }: { badge: string }) {
  return <span className="shoveler-badge">{badge}</span>;
}

function ShovelerCardView({ card }: { card: ShovelerCard }) {
  const hasText = card.title !== undefined || card.description !== undefined || (!card.image && card.badge !== undefined);
  return <div className="shoveler-card">
    {card.image && <div className="shoveler-media"><ShovelerImage address={card.image} />{card.badge !== undefined && <span className="shoveler-media-badge"><ShovelerBadge badge={card.badge} /></span>}</div>}
    {hasText && <div className="shoveler-copy">
      {!card.image && card.badge !== undefined && <ShovelerBadge badge={card.badge} />}
      {card.title !== undefined && <b className="shoveler-title">{card.title}</b>}
      {card.description !== undefined && <span className="shoveler-description">{card.description}</span>}
    </div>}
  </div>;
}

function ShovelerCardContainer({ card, sourceID, onOpenFile }: { card: ShovelerCard; sourceID: string; onOpenFile: (file: FileItem) => void }) {
  const file = card.artifact;
  if (!file) return <ShovelerCardView card={card} />;
  const cardView = <FileCardView file={file} title={card.title} description={card.description} badge={card.badge} />;
  if (file.deleted) return cardView;
  return <button type="button" className="file-card-button" data-testid={sourceID} aria-description={t("Opens %@", file.name)} onClick={() => onOpenFile(file)}>{cardView}</button>;
}

export function ShovelerView({ shoveler, accessibilityPrefix, onOpenFile }: { shoveler: Shoveler; accessibilityPrefix: string; onOpenFile: (file: FileItem) => void }) {
  return <div className="shoveler" data-testid={accessibilityPrefix}>
    {shoveler.cards.map((card, index) => <ShovelerCardContainer key={index} card={card} sourceID={`${accessibilityPrefix}.card.${card.artifact?.path ?? "none"}.${index}`} onOpenFile={onOpenFile} />)}
  </div>;
}
