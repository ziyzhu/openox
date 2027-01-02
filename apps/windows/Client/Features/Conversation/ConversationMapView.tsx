import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bike, Car, Footprints, Map as MapIcon, Maximize2 } from "lucide-react";
import { IconButton } from "../../UI/Surfaces";
import { decodeMap, mapCaption, mapSummary, markerTitle, project, routeMode, type ConversationMap, type MapTransport } from "./ConversationMap";
import { ConversationMapScreen } from "./ConversationMapScreen";
import { t } from "../../../Windows/Renderer/L10n";

const transportIcons = { automobile: Car, walking: Footprints, cycling: Bike };

export function TransportIcon({ transport, size = 18 }: { transport?: MapTransport; size?: number }) {
  const Symbol = transport ? transportIcons[transport] : MapIcon;
  return <Symbol size={size} aria-hidden="true" />;
}

export function ConversationMapCanvas({ map, selected, onSelect }: { map: ConversationMap; selected?: number; onSelect?: (index: number) => void }) {
  const area = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry!.contentRect.width, height: entry!.contentRect.height }));
    observer.observe(area.current!);
    return () => observer.disconnect();
  }, []);
  const places = useMemo(() => {
    const points = map.markers.map(project);
    const xs = points.map(point => point.x), ys = points.map(point => point.y);
    const left = Math.min(...xs), top = Math.min(...ys);
    const spanX = Math.max(Math.max(...xs) - left, 1e-5), spanY = Math.max(Math.max(...ys) - top, 1e-5);
    const insetX = Math.min(90, size.width / 4), insetY = 44;
    const scale = Math.max(0, Math.min((size.width - insetX * 2) / spanX, (size.height - insetY * 2) / spanY));
    const width = (Math.max(...xs) - left) * scale, height = (Math.max(...ys) - top) * scale;
    return points.map(point => ({ x: (size.width - width) / 2 + (point.x - left) * scale, y: (size.height - height) / 2 + (point.y - top) * scale }));
  }, [map, size]);
  return <div className="map-canvas" ref={area}>
    {size.width > 0 && <>
      <svg width={size.width} height={size.height} aria-hidden="true">
        {map.routes.map((route, index) => <line key={index} x1={places[route.from]!.x} y1={places[route.from]!.y} x2={places[route.to]!.x} y2={places[route.to]!.y} />)}
      </svg>
      {map.markers.map((marker, index) => {
        const content = <><i /><span>{markerTitle(marker)}</span></>;
        const position = { left: places[index]!.x, top: places[index]!.y };
        return onSelect
          ? <button type="button" className="map-pin" key={index} style={position} aria-pressed={index === selected} aria-label={markerTitle(marker)} data-testid={"conversation.map.pin." + index} onClick={() => onSelect(index)}>{content}</button>
          : <span className="map-pin" key={index} style={position}>{content}</span>;
      })}
    </>}
  </div>;
}

export function ConversationMapView({ source, testID, fallback, onError }: { source: string; testID: string; fallback: ReactNode; onError: (error: unknown) => void }) {
  const map = useMemo(() => decodeMap(source), [source]);
  const [expanded, setExpanded] = useState(false);
  if (!map) return fallback;
  const caption = !map.routes.length ? mapCaption(map) : map.routes.length === 1 ? t("Route unavailable") : t("Routes unavailable");
  return <>
    <section className="map-card" data-testid={testID + ".mapCard"}>
      <header>
        <span className="map-icon"><TransportIcon transport={map.routes.length === 1 ? routeMode(map.routes[0]!) : undefined} /></span>
        <span className="map-copy"><b className="ellipsis">{mapSummary(map)}</b><small className="ellipsis" data-testid={testID + ".map.caption"}>{caption}</small></span>
        <IconButton label={t("Open map")} data-testid={testID + ".map.expand"} onClick={() => setExpanded(true)}><Maximize2 size={16} /></IconButton>
      </header>
      <button type="button" className="map-open" aria-label={t("Open map, %@", mapSummary(map))} data-testid={testID + ".map"} onClick={() => setExpanded(true)}><ConversationMapCanvas map={map} /></button>
    </section>
    {expanded && <ConversationMapScreen map={map} onClose={() => setExpanded(false)} onError={onError} />}
  </>;
}
