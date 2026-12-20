// Telemetry history of one T2 device (P3-07): battery voltage over time and a simple list of trips from
// `GET /v1/devices/:id/telemetry` range pages. Logic only; the device screen subscribes.
// Privacy (SECURITY.md §6): routes are built only when the device has location consent; the server
// already drops positions without it. Nothing here is persisted or logged.

import { createStore } from "zustand";
import type { TelematicsApi } from "../api/endpoints";
import type { Position, Telemetry } from "../api/schemas";
import { type LoadError, loadErrorOf } from "./devices-store";

export const HOUR_MS = 3_600_000;
/** Windows the screen offers; the server allows at most 31 days per query. */
export const HISTORY_WINDOWS_H = [24, 168] as const;
export type HistoryWindowH = (typeof HISTORY_WINDOWS_H)[number];
/** Points per request (server maximum 1000). */
export const HISTORY_PAGE = 500;
/** Points the first load fetches before it stops and offers "load more" (memory and battery). */
export const HISTORY_FIRST_LOAD_MAX = 2000;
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
  const volts = sorted.map((p) => p.batteryMv / 1000);
  const sampled = downsample(sorted, maxPoints);
  return {
    t: sampled.map((p) => p.ts),
    v: sampled.map((p) => p.batteryMv / 1000),
    unit: "V",
    min: volts.length > 0 ? Math.min(...volts) : null,
    max: volts.length > 0 ? Math.max(...volts) : null,
    latest: volts.at(-1) ?? null,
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
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latE7)) * Math.cos(rad(b.latE7)) * Math.sin(dLon / 2) ** 2;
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
      const speeds = current.samples.map((s) => s.speedKmh).filter((v): v is number => v !== null);
      trips.push({
        startAt: withPos[0]?.ts ?? 0,
        endAt: withPos.at(-1)?.ts ?? 0,
        path,
        distanceKm: km,
        maxSpeedKmh: speeds.length > 0 ? Math.max(...speeds) : null,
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
export function sketchPoints(path: readonly Position[], width: number, height: number): { x: number; y: number }[] {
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

// --- store --------------------------------------------------------------------------------------------

export interface HistoryState {
  deviceId: string | null;
  windowH: HistoryWindowH;
  status: "idle" | "loading" | "ready" | "error";
  error: LoadError | null;
  points: Telemetry[];
  /** More points exist in the window (the first load stopped at HISTORY_FIRST_LOAD_MAX). */
  nextCursor: string | null;
  loadingMore: boolean;
  /** Loads the newest window for a device (from the start of the window, page by page). */
  load(deviceId: string, windowH?: HistoryWindowH): Promise<void>;
  /** Next page of the same window. */
  loadMore(): Promise<void>;
  clear(): void;
}

export interface HistoryDeps {
  api: Pick<TelematicsApi, "telemetryRange">;
  now?(): number;
}

const empty = {
  deviceId: null,
  windowH: 24 as HistoryWindowH,
  status: "idle" as const,
  error: null,
  points: [] as Telemetry[],
  nextCursor: null,
  loadingMore: false,
};

export function createHistoryStore(deps: HistoryDeps) {
  const now = deps.now ?? Date.now;
  /** Bumped on every load and clear: late pages of an older request are dropped. */
  let generation = 0;
  let range: { from: number; to: number } | null = null;

  return createStore<HistoryState>()((set, get) => {
    const page = (deviceId: string, cursor: string | null) => {
      if (range === null) throw new Error("no range");
      return deps.api.telemetryRange(deviceId, {
        from: range.from,
        to: range.to,
        limit: HISTORY_PAGE,
        ...(cursor !== null ? { cursor } : {}),
      });
    };

    return {
      ...empty,

      async load(deviceId, windowH = get().windowH) {
        const gen = ++generation;
        const to = now();
        range = { from: to - windowH * HOUR_MS, to: to + 1 };
        set({ ...empty, deviceId, windowH, status: "loading" });
        const points: Telemetry[] = [];
        let cursor: string | null = null;
        try {
          do {
            const res = await page(deviceId, cursor);
            if (gen !== generation) return;
            points.push(...res.points);
            cursor = res.nextCursor;
          } while (cursor !== null && points.length < HISTORY_FIRST_LOAD_MAX);
        } catch (err) {
          if (gen === generation) set({ status: "error", error: loadErrorOf(err) });
          return;
        }
        set({ status: "ready", points, nextCursor: cursor });
      },

      async loadMore() {
        const { deviceId, nextCursor, loadingMore, status } = get();
        if (deviceId === null || nextCursor === null || loadingMore || status !== "ready") return;
        const gen = generation;
        set({ loadingMore: true });
        try {
          const res = await page(deviceId, nextCursor);
          if (gen !== generation) return;
          set((s) => ({ points: [...s.points, ...res.points], nextCursor: res.nextCursor, loadingMore: false }));
        } catch (err) {
          if (gen === generation) set({ loadingMore: false, error: loadErrorOf(err) });
        }
      },

      clear() {
        generation++;
        range = null;
        set({ ...empty });
      },
    };
  });
}
