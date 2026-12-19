// Map helpers without a map SDK or API key: coordinates as text, "open in maps" links, and the position
// of a point inside a bounding box for the simple static view. Positions are 1e-7 degrees (firmware
// `obda_gnss_fix_t`, backend `latE7/lonE7`).

export interface PositionE7 {
  latE7: number;
  lonE7: number;
}

export interface Degrees {
  lat: number;
  lon: number;
}

/** Valid position in degrees, or null (out of range, not an integer, or the 0/0 "no fix" placeholder). */
export function toDegrees(p: PositionE7): Degrees | null {
  const { latE7, lonE7 } = p;
  if (!Number.isInteger(latE7) || !Number.isInteger(lonE7)) return null;
  if (Math.abs(latE7) > 900_000_000 || Math.abs(lonE7) > 1_800_000_000) return null;
  if (latE7 === 0 && lonE7 === 0) return null;
  return { lat: latE7 / 1e7, lon: lonE7 / 1e7 };
}

/** 6 decimals ≈ 0.1 m, more than GNSS accuracy; "47.918873, 106.917572". */
export function formatCoordinates(d: Degrees): string {
  return `${d.lat.toFixed(6)}, ${d.lon.toFixed(6)}`;
}

export type MapPlatform = "android" | "ios" | "web";

export interface MapLinks {
  /** Opens the phone's map app: geo: on Android, Apple Maps on iOS, OpenStreetMap on the web. */
  native: string;
  /** OpenStreetMap in a browser; works everywhere. */
  web: string;
}

/**
 * Links that show the point in another app. No label or other text is added: only the coordinates leave
 * the app, and only when the user taps the link.
 */
export function buildMapLinks(p: PositionE7, platform: MapPlatform, zoom = 16): MapLinks | null {
  const d = toDegrees(p);
  if (d === null) return null;
  const lat = d.lat.toFixed(6);
  const lon = d.lon.toFixed(6);
  const z = Math.min(19, Math.max(1, Math.round(zoom)));
  const web = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=${z}/${lat}/${lon}`;
  const native =
    platform === "android"
      ? `geo:${lat},${lon}?q=${lat},${lon}`
      : platform === "ios"
        ? `https://maps.apple.com/?ll=${lat},${lon}&q=${lat},${lon}&z=${z}`
        : web;
  return { native, web };
}

export interface BoundingBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

/** Mongolia, rounded outwards. */
export const MONGOLIA_BBOX: BoundingBox = { south: 41.5, west: 87.7, north: 52.2, east: 120.0 };

/** Where the point sits in the box: x from west (0) to east (1), y from north (0) to south (1); null outside. */
export function positionInBox(d: Degrees, box: BoundingBox = MONGOLIA_BBOX): { x: number; y: number } | null {
  if (d.lat < box.south || d.lat > box.north || d.lon < box.west || d.lon > box.east) return null;
  return {
    x: (d.lon - box.west) / (box.east - box.west),
    y: (box.north - d.lat) / (box.north - box.south),
  };
}
