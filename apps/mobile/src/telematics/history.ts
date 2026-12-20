// Telemetry history of one T2 device (P3-07): battery voltage over time and a simple list of trips from
// `GET /v1/devices/:id/telemetry` range pages. Logic only; the device screen subscribes.
// Privacy (SECURITY.md §6): routes are built only when the device has location consent; the server
// already drops positions without it. Nothing here is persisted or logged.

import { createStore } from "zustand";
import type { TelematicsApi } from "../api/endpoints";
import type { Position, Telemetry } from "../api/schemas";
import { type LoadError, loadErrorOf } from "./devices-store";

export const HOUR_MS = 3_600_000;
/** History is loaded one day at a time, newest day first ("load older" adds the day before). */
export const HISTORY_CHUNK_MS = 24 * HOUR_MS;
/** How far back "load older" goes (the server keeps 90 days and answers at most 31 days per query). */
export const HISTORY_MAX_AGE_MS = 30 * 24 * HOUR_MS;
/** Points per request (server maximum 1000). */
export const HISTORY_PAGE = 500;
/**
 * Points loaded per day at most (6 pages). One sample every 30 s while driving is 2880 a day at worst, so
 * this rarely cuts; when it does the day's newest part is missing and the screen says so.
 */
export const HISTORY_CHUNK_MAX_POINTS = 3000;
/** Points drawn in the voltage chart. */
export const CHART_MAX_POINTS = 200;
/** A gap longer than this between two samples ends a trip. */
export const TRIP_GAP_MS = 10 * 60_000;

// --- voltage ------------------------------------------------------------------------------------------

export interface VoltageSeries {
  /** Epoch ms, ascending. */
  t: number[];
  /** Volts. */
  v: number[];
  unit: "V";
  min: number | null;
  max: number | null;
  latest: number | null;
}

/** Every `step`-th point plus the last one, so a long window still draws quickly. */
export function downsample<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max || max < 2) return [...items];
  const step = (items.length - 1) / (max - 1);
  const out: T[] = [];
  for (let i = 0; i < max; i++) {
    const item = items[Math.round(i * step)];
    if (item !== undefined) out.push(item);
  }
  return out;
}

export function voltageSeries(points: readonly Telemetry[], maxPoints = CHART_MAX_POINTS): VoltageSeries {
  const sorted = [...points].sort((a, b) => a.ts - b.ts);
  // A loop, not Math.min(...): a month of samples is too many arguments for one call.
  let min: number | null = null;
  let max: number | null = null;
  for (const p of sorted) {
    const v = p.batteryMv / 1000;
    if (min === null || v < min) min = v;
    if (max === null || v > max) max = v;
  }
  const sampled = downsample(sorted, maxPoints);
  const last = sorted.at(-1);
  return {
    t: sampled.map((p) => p.ts),
    v: sampled.map((p) => p.batteryMv / 1000),
    unit: "V",
    min,
    max,
    latest: last === undefined ? null : last.batteryMv / 1000,
  };
}

// --- trips --------------------------------------------------------------------------------------------

export interface Trip {
  startAt: number;
  endAt: number;
  /** Positions in time order (1e-7 degrees). */
  path: Position[];
  distanceKm: number;
  maxSpeedKmh: number | null;
}

const EARTH_RADIUS_KM = 6371.0088;

/** Great-circle distance (haversine) between two positions in 1e-7 degrees. */
export function distanceKm(a: Position, b: Position): number {
  const rad = (e7: number) => ((e7 / 1e7) * Math.PI) / 180;
  const dLat = rad(b.latE7 - a.latE7);
  const dLon = rad(b.lonE7 - a.lonE7);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latE7)) * Math.cos(rad(b.latE7)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

const moving = (p: Telemetry) => p.ignition || p.powerState === "DRIVING";

/**
 * Trips = runs of samples with the ignition on (or DRIVING) and a position, split where the ignition goes
 * off or two samples are more than `gapMs` apart. Trips with fewer than two positions are dropped (no
 * route to show).
 */
export function splitTrips(points: readonly Telemetry[], gapMs = TRIP_GAP_MS): Trip[] {
  const sorted = [...points].sort((a, b) => a.ts - b.ts);
  const trips: Trip[] = [];
  let current: { samples: Telemetry[] } | null = null;
  const close = () => {
    if (current === null) return;
    const withPos = current.samples.filter((s) => s.location !== null);
    if (withPos.length >= 2) {
      const path = withPos.map((s) => s.location as Position);
      let km = 0;
      for (let i = 1; i < path.length; i++) km += distanceKm(path[i - 1] as Position, path[i] as Position);
      let maxSpeed: number | null = null;
      for (const s of current.samples) {
        if (s.speedKmh !== null && (maxSpeed === null || s.speedKmh > maxSpeed)) maxSpeed = s.speedKmh;
      }
      trips.push({
        startAt: withPos[0]?.ts ?? 0,
        endAt: withPos.at(-1)?.ts ?? 0,
        path,
        distanceKm: km,
        maxSpeedKmh: maxSpeed,
      });
    }
    current = null;
  };
  let last: Telemetry | null = null;
  for (const p of sorted) {
    if (!moving(p) || (last !== null && p.ts - last.ts > gapMs)) close();
    if (moving(p)) {
      current ??= { samples: [] };
      current.samples.push(p);
    }
    last = p;
  }
  close();
  return trips.reverse(); // newest first
}

/** The trip's path scaled into a `width` × `height` box (north up), for a tile-free sketch. */
export function sketchPoints(
  path: readonly Position[],
  width: number,
  height: number,
): { x: number; y: number }[] {
  if (path.length === 0 || width <= 0 || height <= 0) return [];
  const lats = path.map((p) => p.latE7);
  const lons = path.map((p) => p.lonE7);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLon = Math.min(...lons);
  const maxLon = Math.max(...lons);
  // Longitude degrees shrink with latitude; keep the shape by scaling both axes the same way.
  const cos = Math.cos((((minLat + maxLat) / 2 / 1e7) * Math.PI) / 180);
  const spanX = Math.max((maxLon - minLon) * cos, 1);
  const spanY = Math.max(maxLat - minLat, 1);
  const scale = Math.min(width / spanX, height / spanY);
  const offX = (width - spanX * scale) / 2;
  const offY = (height - spanY * scale) / 2;
  return path.map((p) => ({
    x: offX + (p.lonE7 - minLon) * cos * scale,
    y: height - (offY + (p.latE7 - minLat) * scale),
  }));
}

// --- screen model -----------------------------------------------------------------------------------

/** Trips listed at first; "show more" adds this many again. */
export const TRIPS_PAGE = 10;

export interface HistoryView {
  voltage: VoltageSeries;
  /** Newest first; empty without location consent (positions are not even looked at then). */
  trips: Trip[];
  /** Why no route is listed. */
  tripsMissing: "no_consent" | "no_trips" | null;
}

/**
 * What the history screen shows. Routes only with the device's location consent (SECURITY.md §6): the
 * server already drops positions without it, and the app does not build routes from any it still holds.
 */
export function buildHistoryView(points: readonly Telemetry[], locationConsent: boolean): HistoryView {
  const voltage = voltageSeries(points);
  if (!locationConsent) return { voltage, trips: [], tripsMissing: "no_consent" };
  const trips = splitTrips(points);
  return { voltage, trips, tripsMissing: trips.length === 0 ? "no_trips" : null };
}

// --- store --------------------------------------------------------------------------------------------

export interface HistoryState {
  deviceId: string | null;
  status: "idle" | "loading" | "ready" | "error";
  error: LoadError | null;
  /** Every loaded sample, ascending by time. */
  points: Telemetry[];
  /** Start (epoch ms) of the oldest loaded day; null before the first load. */
  loadedFrom: number | null;
  /** A day had more samples than HISTORY_CHUNK_MAX_POINTS; its newest part is not shown. */
  truncated: boolean;
  /** "Load older" is offered (not yet HISTORY_MAX_AGE_MS back). */
  canLoadOlder: boolean;
  loadingOlder: boolean;
  /** The last day, newest first; replaces what was loaded. */
  load(deviceId: string): Promise<void>;
  /** The day before the oldest loaded one. */
  loadOlder(): Promise<void>;
  clear(): void;
}

export interface HistoryDeps {
  api: Pick<TelematicsApi, "telemetryRange">;
  now?(): number;
}

const empty = {
  deviceId: null,
  status: "idle" as const,
  error: null,
  points: [] as Telemetry[],
  loadedFrom: null,
  truncated: false,
  canLoadOlder: false,
  loadingOlder: false,
};

/** Joins two ascending runs and drops samples with the same time (a day boundary seen twice). */
export function mergePoints(a: readonly Telemetry[], b: readonly Telemetry[]): Telemetry[] {
  const out = [...a, ...b].sort((x, y) => x.ts - y.ts);
  return out.filter((p, i) => i === 0 || p.ts !== out[i - 1]?.ts);
}

/**
 * Telemetry history of one device. Each day `[from, to)` is fetched page by page (cursor) up to
 * HISTORY_CHUNK_MAX_POINTS. A newer `load` or `clear` makes the answers of older requests be dropped, so
 * a slow page of another device never lands on this screen.
 */
export function createHistoryStore(deps: HistoryDeps) {
  const now = deps.now ?? Date.now;
  /** Bumped on every load and clear. */
  let generation = 0;

  return createStore<HistoryState>()((set, get) => {
    const fetchChunk = async (
      deviceId: string,
      from: number,
      to: number,
      gen: number,
    ): Promise<{ points: Telemetry[]; truncated: boolean } | null> => {
      const points: Telemetry[] = [];
      let cursor: string | null = null;
      do {
        const res = await deps.api.telemetryRange(deviceId, {
          from,
          to,
          limit: HISTORY_PAGE,
          ...(cursor !== null ? { cursor } : {}),
        });
        if (gen !== generation) return null;
        points.push(...res.points);
        cursor = res.nextCursor;
      } while (cursor !== null && points.length < HISTORY_CHUNK_MAX_POINTS);
      return { points, truncated: cursor !== null };
    };

    return {
      ...empty,

      async load(deviceId) {
        const gen = ++generation;
        const t = now();
        // `to` is exclusive; +1 keeps a sample stamped exactly now.
        const to = t + 1;
        const from = to - HISTORY_CHUNK_MS;
        set({ ...empty, deviceId, status: "loading" });
        try {
          const chunk = await fetchChunk(deviceId, from, to, gen);
          if (chunk === null) return;
          set({
            status: "ready",
            points: mergePoints([], chunk.points),
            loadedFrom: from,
            truncated: chunk.truncated,
            canLoadOlder: from > t - HISTORY_MAX_AGE_MS,
          });
        } catch (err) {
          if (gen === generation) set({ status: "error", error: loadErrorOf(err) });
        }
      },

      async loadOlder() {
        const { deviceId, loadedFrom, loadingOlder, status, canLoadOlder } = get();
        if (deviceId === null || loadedFrom === null || loadingOlder || status !== "ready" || !canLoadOlder) {
          return;
        }
        const gen = generation;
        const to = loadedFrom;
        const from = to - HISTORY_CHUNK_MS;
        set({ loadingOlder: true, error: null });
        try {
          const chunk = await fetchChunk(deviceId, from, to, gen);
          if (chunk === null) return;
          set((s) => ({
            points: mergePoints(chunk.points, s.points),
            loadedFrom: from,
            truncated: s.truncated || chunk.truncated,
            canLoadOlder: from > now() - HISTORY_MAX_AGE_MS,
            loadingOlder: false,
          }));
        } catch (err) {
          if (gen === generation) set({ loadingOlder: false, error: loadErrorOf(err) });
        }
      },

      clear() {
        generation++;
        set({ ...empty });
      },
    };
  });
}
