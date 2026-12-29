import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { shell } from "electron";
import { powershell } from "../Shared/system";

type Point = { latitude: number; longitude: number };
type Place = Point & { id: string; name: string | null; address: string | null; city: string | null; country: string | null; countryCode: string | null;
  category: string | null; distanceMeters: number | null; phone: null; timezone: null; url: string };
type Location = Point & { horizontalAccuracyMeters: number; capturedAt: string; authorizationAccuracy: string; accuracy: string; timezone: string;
  displayName: null; city: null; region: null; country: null; countryCode: null };
type Photon = { geometry?: { coordinates?: [number, number] }; properties?: Record<string, unknown> };
const valid = (point: Point) => Number.isFinite(point.latitude) && Math.abs(point.latitude) <= 90 &&
  Number.isFinite(point.longitude) && Math.abs(point.longitude) <= 180;
const rad = (value: number) => value * Math.PI / 180;

export async function currentLocation(): Promise<Location> {
  if (process.platform !== "win32") throw new Error("Device location is available on Windows");
  const source = `[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName System.Device
\$watcher=New-Object System.Device.Location.GeoCoordinateWatcher
try {
  if(-not \$watcher.TryStart(\$false,[TimeSpan]::FromSeconds(12))){throw 'Location is unavailable'}
  \$p=\$watcher.Position.Location
  if(\$p.IsUnknown){throw 'Location is unavailable'}
  @{latitude=\$p.Latitude;longitude=\$p.Longitude;horizontalAccuracyMeters=\$p.HorizontalAccuracy;capturedAt=\$watcher.Position.Timestamp.UtcDateTime.ToString('o')}|ConvertTo-Json -Compress
} finally { \$watcher.Dispose() }`;
  let answer: Partial<Location>;
  try {
    const result = await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 18000 });
    answer = JSON.parse(result.stdout) as Partial<Location>;
  } catch { throw new Error("Windows could not determine your location. Check Location access in Windows Privacy & security settings."); }
  const point = { latitude: Number(answer.latitude), longitude: Number(answer.longitude) };
  if (!valid(point)) throw new Error("No device location is available");
  return { ...point, horizontalAccuracyMeters: Number(answer.horizontalAccuracyMeters) || 0, capturedAt: answer.capturedAt ?? new Date().toISOString(),
    authorizationAccuracy: "system", accuracy: "system", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    displayName: null, city: null, region: null, country: null, countryCode: null };
}

function distance(a: Point, b: Point) {
  const angle = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) *
    Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return Math.round(12742000 * Math.asin(Math.sqrt(Math.min(1, angle))));
}

function label(value: unknown) { return typeof value === "string" && value.trim() ? value : null; }

function maps(point: string, mode?: string) {
  if (mode) {
    const url = new URL("https://www.google.com/maps/dir/");
    url.search = new URLSearchParams({ api: "1", destination: point,
      travelmode: { automobile: "driving", walking: "walking", transit: "transit", cycling: "bicycling" }[mode] ?? "driving" }).toString();
    return url.href;
  }
  const url = new URL("https://www.google.com/maps/search/");
  url.search = new URLSearchParams({ api: "1", query: point }).toString();
  return url.href;
}

export async function openPlace(point: string, mode?: string) {
  if (!point.trim()) throw new Error("Enter a place");
  await shell.openExternal(maps(point.replace(/^geo:/, ""), mode));
  return { opened: true };
}

export async function places(query: string, limit: number, nearby?: { center: Point; radius: number }): Promise<Place[]> {
  if (!query.trim()) return [];
  const endpoint = new URL("https://photon.komoot.io/api/");
  endpoint.searchParams.set("q", query.slice(0, 400));
  endpoint.searchParams.set("limit", String(limit));
  if (nearby) {
    endpoint.searchParams.set("lat", nearby.center.latitude.toString());
    endpoint.searchParams.set("lon", nearby.center.longitude.toString());
  }
  const response = await fetch(endpoint, { redirect: "error", signal: AbortSignal.timeout(12000),
    headers: { accept: "application/json", "user-agent": "OpenOx-Windows/1.2.0" } });
  if (!response.ok) throw new Error("Map search did not respond. Try opening the place in a map.");
  const result = await response.json() as { features?: Photon[] };
  return (result.features ?? []).slice(0, limit).flatMap(item => {
    const point = { latitude: Number(item.geometry?.coordinates?.[1]), longitude: Number(item.geometry?.coordinates?.[0]) };
    if (!valid(point)) return [];
    const props = item.properties ?? {};
    const distanceMeters = nearby ? distance(nearby.center, point) : null;
    if (nearby && distanceMeters !== null && distanceMeters > nearby.radius) return [];
    const id = "geo:" + point.latitude + "," + point.longitude;
    return [{ ...point, id, name: label(props.name), address: [props.housenumber, props.street, props.city, props.state, props.country].map(label).filter(Boolean).join(", ") || null,
      city: label(props.city), country: label(props.country), countryCode: label(props.countrycode), category: label(props.osm_value),
      distanceMeters, phone: null, timezone: null, url: maps(id.slice(4)) }];
  });
}
