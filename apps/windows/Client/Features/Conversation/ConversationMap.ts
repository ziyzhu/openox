import { t } from "../../../Windows/Renderer/L10n";
export type MapTransport = "automobile" | "walking" | "cycling";
export interface MapMarker {
  latitude: number; longitude: number; label?: string; placeID?: string;
  detail?: { title?: string; description?: string; address?: string; url?: string };
}
export interface MapRoute { from: number; to: number; transport?: MapTransport }
export interface ConversationMap { markers: MapMarker[]; routes: MapRoute[] }

export const transports: Record<MapTransport, { label: string; mode: string }> = {
  automobile: { label: "Drive", mode: "driving" },
  walking: { label: "Walk", mode: "walking" },
  cycling: { label: "Cycle", mode: "bicycling" },
};

const maximumRoutes = 5;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, limit: number) => value === undefined || value === null || (typeof value === "string" && value.length <= limit);
const within = (value: unknown, limit: number) => typeof value === "number" && Math.abs(value) <= limit;

function validMarker(value: unknown): value is MapMarker {
  if (!record(value) || !within(value.latitude, 90) || !within(value.longitude, 180) || !text(value.label, 200) || !text(value.placeID, 200)) return false;
  const detail = value.detail ?? {};
  return record(detail) && ["title", "description", "address", "url"].every(name => text(detail[name], 2000));
}

function validRoute(value: unknown, count: number): value is MapRoute {
  if (!record(value)) return false;
  const place = (index: unknown) => Number.isInteger(index) && Number(index) >= 0 && Number(index) < count;
  return place(value.from) && place(value.to) && value.from !== value.to &&
    (value.transport === undefined || value.transport === null || (typeof value.transport === "string" && Object.hasOwn(transports, value.transport)));
}

export function decodeMap(source: string): ConversationMap | undefined {
  if (new TextEncoder().encode(source).length > 65536) return undefined;
  let value: unknown;
  try { value = JSON.parse(source); } catch { return undefined; }
  if (!record(value) || !Array.isArray(value.markers)) return undefined;
  const { markers } = value;
  const routes = value.routes ?? [];
  if (markers.length < 1 || markers.length > 50 || !markers.every(validMarker)) return undefined;
  if (!Array.isArray(routes) || routes.length > maximumRoutes || !routes.every(route => validRoute(route, markers.length))) return undefined;
  return { markers, routes };
}

export const markerTitle = (marker: MapMarker) => marker.detail?.title ?? marker.label ?? t("Place");
export const routeMode = (route: MapRoute) => route.transport ?? "automobile";
export const routeTitle = (map: ConversationMap, route: MapRoute) => `${markerTitle(map.markers[route.from]!)} → ${markerTitle(map.markers[route.to]!)}`;

export function mapSummary(map: ConversationMap) {
  if (map.routes.length === 1) return routeTitle(map, map.routes[0]!);
  return map.markers.length === 1 ? markerTitle(map.markers[0]!) : t("%lld places", map.markers.length);
}

export function mapCaption(map: ConversationMap) {
  return map.markers.length === 1 ? map.markers[0]!.detail?.address ?? t("Map") : map.markers.map(markerTitle).join(" · ");
}

export function website(marker: MapMarker) {
  const url = URL.parse(marker.detail?.url ?? "");
  return url?.protocol === "https:" && url.host && !url.username && !url.password ? url.href : undefined;
}

export function project({ latitude, longitude }: MapMarker) {
  const radians = Math.max(-85, Math.min(85, latitude)) * Math.PI / 180;
  return { x: (longitude + 180) / 360, y: (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 };
}

const point = (marker: MapMarker) => marker.latitude + "," + marker.longitude;
export const placeAddress = (marker: MapMarker) => "https://www.google.com/maps/search/?" + new URLSearchParams({ api: "1", query: point(marker) });
export const directionsAddress = (map: ConversationMap, route: MapRoute, transport: MapTransport) => "https://www.google.com/maps/dir/?" +
  new URLSearchParams({ api: "1", origin: point(map.markers[route.from]!), destination: point(map.markers[route.to]!), travelmode: transports[transport].mode });
