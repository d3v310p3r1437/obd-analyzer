// Replay of a recorded live-data session (engineer mode, P2-09). Pure: the screen drives the
// clock with a timer and feeds `seriesAt` into the same charts as live data.

import { SERIES_LENGTH, type RecordedSample, type Series } from "../live/live-store";

export interface Replay {
  /** Time zero (recording start), ms since epoch. */
  t0: number;
  durationMs: number;
  /** Series keys `${ecu}:${pid}:${field}`, sorted. */
  keys: string[];
  data: Record<string, Series>;
}

export function buildReplay(
  samples: readonly RecordedSample[],
  opts: { startedAt?: number; unitOf(pid: number, field: string): string },
): Replay {
  const sorted = samples.filter((x) => Number.isFinite(x.t)).sort((a, b) => a.t - b.t);
  const data: Record<string, Series> = {};
  for (const x of sorted) {
    const key = `${x.ecu}:${x.pid}:${x.field}`;
    const series = (data[key] ??= { t: [], v: [], unit: opts.unitOf(x.pid, x.field) });
    series.t.push(x.t);
    series.v.push(x.value);
  }
  const first = sorted[0]?.t;
  const last = sorted.at(-1)?.t;
  const t0 = opts.startedAt ?? first ?? 0;
  return {
    t0,
    durationMs: last === undefined ? 0 : Math.max(0, last - t0),
    keys: Object.keys(data).sort(),
    data,
  };
}

/** Index of the first element greater than `t` (sorted ascending). */
export function upperBound(values: readonly number[], t: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((values[mid] as number) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** What the charts show at `positionMs`: the last `maxPoints` samples per series up to that time. */
export function seriesAt(
  replay: Replay,
  positionMs: number,
  maxPoints = SERIES_LENGTH,
): Record<string, Series> {
  const until = replay.t0 + positionMs;
  const out: Record<string, Series> = {};
  for (const key of replay.keys) {
    const s = replay.data[key];
    if (!s) continue;
    const end = upperBound(s.t, until);
    const start = Math.max(0, end - maxPoints);
    out[key] = { t: s.t.slice(start, end), v: s.v.slice(start, end), unit: s.unit };
  }
  return out;
}

export const REPLAY_SPEEDS = [1, 2, 4, 8] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];

export interface ReplayClock {
  positionMs: number;
  playing: boolean;
  speed: ReplaySpeed;
  /** Wall time of the last update while playing. */
  lastTick: number;
}

export function initialClock(): ReplayClock {
  return { positionMs: 0, playing: false, speed: 1, lastTick: 0 };
}

const clamp = (v: number, duration: number) => Math.min(Math.max(v, 0), Math.max(duration, 0));

/** Moves the position by elapsed wall time × speed; stops at the end. */
export function advanceClock(c: ReplayClock, now: number, durationMs: number): ReplayClock {
  if (!c.playing) return c;
  const dt = now - c.lastTick;
  if (dt <= 0) return c;
  const positionMs = clamp(c.positionMs + dt * c.speed, durationMs);
  return { ...c, positionMs, lastTick: now, playing: positionMs < durationMs };
}

export function playClock(c: ReplayClock, now: number, durationMs: number): ReplayClock {
  const positionMs = c.positionMs >= durationMs ? 0 : c.positionMs;
  return { ...c, positionMs, playing: durationMs > 0, lastTick: now };
}

export function pauseClock(c: ReplayClock, now: number, durationMs: number): ReplayClock {
  return { ...advanceClock(c, now, durationMs), playing: false };
}

export function seekClock(c: ReplayClock, positionMs: number, now: number, durationMs: number): ReplayClock {
  return { ...c, positionMs: clamp(positionMs, durationMs), lastTick: now };
}

export function setClockSpeed(c: ReplayClock, speed: number, now: number, durationMs: number): ReplayClock {
  const known = REPLAY_SPEEDS.find((s) => s === speed);
  if (known === undefined) return c;
  return { ...advanceClock(c, now, durationMs), speed: known };
}

/** "m:ss" (or "h:mm:ss") for replay positions and recording lengths. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
