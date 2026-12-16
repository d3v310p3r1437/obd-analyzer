// Helpers for the synchronized engineer-mode charts (shared time axis, cursor, readouts).

import type { Series } from "../live/live-store";
import { upperBound } from "./replay";

export interface TimeRange {
  start: number;
  end: number;
}

/** Earliest and latest time over all series; a single instant gets a 1 ms span. */
export function sharedTimeRange(series: readonly Series[]): TimeRange | null {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const s of series) {
    const first = s.t[0];
    const last = s.t.at(-1);
    if (first === undefined || last === undefined) continue;
    start = Math.min(start, first);
    end = Math.max(end, last);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end: end > start ? end : start + 1 };
}

/** Value of the last point at or before `t`; null before the first point. */
export function valueAt(series: Series, t: number): number | null {
  const i = upperBound(series.t, t) - 1;
  return i >= 0 ? (series.v[i] ?? null) : null;
}

export function seriesStats(series: Series): { min: number; max: number; last: number } | null {
  const last = series.v.at(-1);
  if (last === undefined) return null;
  let min = last;
  let max = last;
  for (const v of series.v) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max, last };
}

/** Screen x (0..width) → time on the shared axis, clamped to the range. */
export function cursorTime(x: number, width: number, range: TimeRange): number {
  if (width <= 0) return range.start;
  const ratio = Math.min(Math.max(x / width, 0), 1);
  return range.start + ratio * (range.end - range.start);
}

export function xForTime(t: number, width: number, range: TimeRange): number {
  const span = range.end - range.start || 1;
  return ((t - range.start) / span) * width;
}
