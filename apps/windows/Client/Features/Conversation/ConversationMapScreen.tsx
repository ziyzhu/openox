import { useState, type ReactNode } from "react";
import { ArrowUpRight, CornerUpRight, MapPin, X } from "lucide-react";
import { call } from "../../OxClient";
import { chevron } from "../../UI/SettingsComponents";
import { Button, IconButton, Modal } from "../../UI/Surfaces";
import { directionsAddress, mapCaption, mapSummary, markerTitle, placeAddress, routeMode, routeTitle, transports, website, type ConversationMap, type MapMarker, type MapTransport } from "./ConversationMap";
import { ConversationMapCanvas, TransportIcon } from "./ConversationMapView";
import { t } from "../../../Windows/Renderer/L10n";

type Selection = { type: "place" | "route"; index: number };

function Header({ icon, title, subtitle, testID, onClose }: { icon: ReactNode; title: string; subtitle?: string; testID: string; onClose?: () => void }) {
  return <header className="map-details-head">
    <span className="map-icon">{icon}</span>
    <span className="map-copy"><b data-testid={testID + ".title"}>{title}</b>{subtitle && <small data-testid={testID + ".subtitle"}>{subtitle}</small>}</span>
    {onClose && <IconButton label={t("Close details")} data-testid={testID + ".close"} onClick={onClose}><X size={16} /></IconButton>}
  </header>;
}

function Row({ icon, title, subtitle, testID, onClick }: { icon: ReactNode; title: string; subtitle?: string; testID: string; onClick: () => void }) {
  return <button type="button" className="map-row" data-testid={testID} onClick={onClick}>
    <span className="map-icon">{icon}</span>
    <span className="map-copy"><b className="ellipsis">{title}</b>{subtitle && <small className="ellipsis">{subtitle}</small>}</span>
    {chevron}
  </button>;
}

function PlaceDetails({ marker, open, onClose }: { marker: MapMarker; open: (url: string) => void; onClose: () => void }) {
  const site = website(marker);
  return <>
    <Header icon={<MapPin size={18} />} title={markerTitle(marker)} subtitle={marker.detail?.address} testID="conversation.map.detail" onClose={onClose} />
    {marker.detail?.description && <p data-testid="conversation.map.detail.description">{marker.detail.description}</p>}
    <div className="map-actions">
      <Button small tone="primary" data-testid="conversation.map.detail.openInMaps" onClick={() => open(placeAddress(marker))}>{t("Open in Maps")}<ArrowUpRight size={14} /></Button>
      {site && <Button small data-testid="conversation.map.detail.website" onClick={() => open(site)}>{t("Website")}<ArrowUpRight size={14} /></Button>}
    </div>
  </>;
}

export function ConversationMapScreen({ map, onClose, onError }: { map: ConversationMap; onClose: () => void; onError: (error: unknown) => void }) {
  const [selection, setSelection] = useState<Selection>();
  const [modes, setModes] = useState(() => map.routes.map(routeMode));
  const open = (url: string) => void call("openExternal", { url }).catch(onError);
  const clear = () => setSelection(undefined);
  const route = selection?.type === "route" ? map.routes[selection.index] : undefined;
  const place = selection?.type === "place" ? map.markers[selection.index] : undefined;
  const mode = selection?.type === "route" ? modes[selection.index]! : "automobile";
  return <Modal className="right" data-mode="overlay" data-panel="true" data-size="large" aria-label={t("Map")} data-testid="conversation.map.screen" onDismiss={onClose} onBack={selection ? clear : onClose}>
    <div className="panel-head">
      <Button aria-label={t("Close map")} data-testid="conversation.map.close" onClick={onClose}>{t("Close")}</Button>
      <b className="ellipsis">{mapSummary(map)}</b>
      {map.markers.length > 1 && <Button data-testid="conversation.map.showAll" disabled={!selection} onClick={clear}>{t("Show all places")}</Button>}
    </div>
    <div className="map-screen">
      <ConversationMapCanvas map={map} selected={selection?.type === "place" ? selection.index : undefined} onSelect={index => setSelection({ type: "place", index })} />
      <div className="map-details" key={selection ? selection.type + selection.index : "overview"}>
        {place ? <PlaceDetails marker={place} open={open} onClose={clear} />
          : route ? <>
            <Header icon={<TransportIcon transport={mode} />} title={routeTitle(map, route)} subtitle={t("Route unavailable")} testID="conversation.map.routeDetail" onClose={clear} />
            <div className="appearance-theme" role="radiogroup" aria-label={t("Travel mode")} data-testid="conversation.map.routeDetail.mode">
              {(Object.keys(transports) as MapTransport[]).map(value => <button type="button" role="radio" aria-checked={value === mode} aria-pressed={value === mode} key={value}
                onClick={() => setModes(current => current.map((item, index) => index === selection!.index ? value : item))}>{value === "automobile" ? t("Drive") : value === "walking" ? t("Walk") : t("Cycle")}</button>)}
            </div>
            <p data-testid="conversation.map.routeDetail.unavailable">{t("Ox can’t work out routes on Windows. Open the directions in Maps instead.")}</p>
            <div className="map-actions"><Button small tone="primary" data-testid="conversation.map.routeDetail.directions" onClick={() => open(directionsAddress(map, route, mode))}><CornerUpRight size={14} />{t("Directions in Maps")}</Button></div>
          </> : <>
            <Header icon={<TransportIcon transport={map.routes.length === 1 ? modes[0] : undefined} />} title={mapSummary(map)} subtitle={map.routes.length === 1 ? t("Route unavailable") : mapCaption(map)} testID="conversation.map.overview" />
            {map.routes.map((item, index) => <Row key={"route" + index} icon={<TransportIcon transport={modes[index]} />} title={routeTitle(map, item)} subtitle={t("Route unavailable")}
              testID={"conversation.map.route." + index} onClick={() => setSelection({ type: "route", index })} />)}
            {map.markers.map((marker, index) => <Row key={"place" + index} icon={<MapPin size={18} />} title={markerTitle(marker)} subtitle={marker.detail?.address}
              testID={"conversation.map.place." + index} onClick={() => setSelection({ type: "place", index })} />)}
          </>}
      </div>
    </div>
  </Modal>;
}
