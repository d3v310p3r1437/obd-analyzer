import { describe, expect, it, vi } from "vitest";
import type { TelematicsApi, TelemetryRangeQuery } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type { Telemetry, TelemetryPage } from "../src/api/schemas";
import {
  HISTORY_CHUNK_MAX_POINTS,
  HISTORY_CHUNK_MS,
  HISTORY_MAX_AGE_MS,
  HISTORY_PAGE,
  TRIP_GAP_MS,
  buildHistoryView,
  createHistoryStore,
  distanceKm,
  downsample,
  mergePoints,
  sketchPoints,
  splitTrips,
  voltageSeries,
} from "../src/telematics/history";
import { NOW, TELEMETRY } from "./telematics-fixtures";

const MIN = 60_000;
const UB = { latE7: 479_188_730, lonE7: 1_069_175_720 };

function sample(ts: number, over: Partial<Telemetry> = {}): Telemetry {
  return { ...TELEMETRY, ts, receivedAt: ts + 500, ...over };
}

/** A drive: `n` samples one minute apart, moving north ~1.1 km per minute. */
function drive(start: number, n: number, speed = 60): Telemetry[] {
  return Array.from({ length: n }, (_, i) =>
    sample(start + i * MIN, {
      ignition: true,
      powerState: "DRIVING",
      speedKmh: speed + i,
      location: { latE7: UB.latE7 + i * 100_000, lonE7: UB.lonE7 },
    }),
  );
}

describe("voltage series", () => {
  it("converts mV to volts, sorts, and keeps min/max/latest of every point", () => {
    const s = voltageSeries([
      sample(NOW - 2 * MIN, { batteryMv: 12_400 }),
      sample(NOW - 3 * MIN, { batteryMv: 11_900 }),
      sample(NOW - MIN, { batteryMv: 14_100 }),
    ]);
    expect(s).toEqual({
      t: [NOW - 3 * MIN, NOW - 2 * MIN, NOW - MIN],
      v: [11.9, 12.4, 14.1],
      unit: "V",
      min: 11.9,
      max: 14.1,
      latest: 14.1,
    });
    expect(voltageSeries([])).toMatchObject({ t: [], v: [], min: null, max: null, latest: null });
  });

  it("downsamples long series but keeps the first and last point", () => {
    const items = Array.from({ length: 1001 }, (_, i) => i);
    const out = downsample(items, 11);
    expect(out).toHaveLength(11);
    expect(out[0]).toBe(0);
    expect(out.at(-1)).toBe(1000);
    expect(downsample([1, 2, 3], 10)).toEqual([1, 2, 3]);
    // A month of samples does not overflow the stack.
    const many = Array.from({ length: 100_000 }, (_, i) => sample(i * 1000, { batteryMv: 12_000 + (i % 7) }));
    const s = voltageSeries(many, 200);
    expect(s.v).toHaveLength(200);
    expect(s.min).toBe(12);
    expect(s.max).toBe(12.006);
  });
});

describe("trips", () => {
  it("measures great-circle distance", () => {
    // 0.1° of latitude ≈ 11.12 km.
    expect(distanceKm(UB, { latE7: UB.latE7 + 1_000_000, lonE7: UB.lonE7 })).toBeCloseTo(11.12, 1);
    expect(distanceKm(UB, UB)).toBe(0);
  });

  it("splits at ignition off and at long gaps, newest first, with distance and top speed", () => {
    const first = drive(NOW - 120 * MIN, 5);
    const parked = [sample(NOW - 100 * MIN), sample(NOW - 90 * MIN)];
    const second = drive(NOW - 60 * MIN, 3, 40);
    const afterGap = drive(NOW - 60 * MIN + 2 * MIN + TRIP_GAP_MS + MIN, 2, 30);
    const trips = splitTrips([...second, ...parked, ...first, ...afterGap]);
    expect(trips).toHaveLength(3);
    expect(trips.map((t) => t.startAt)).toEqual([afterGap[0]?.ts, second[0]?.ts, first[0]?.ts]);
    expect(trips[2]).toMatchObject({ endAt: first[4]?.ts, maxSpeedKmh: 64 });
    expect(trips[2]?.path).toHaveLength(5);
    expect(trips[2]?.distanceKm).toBeCloseTo(4.45, 1);
  });

  it("drops trips with fewer than two positions", () => {
    const noFix = drive(NOW - 10 * MIN, 4).map((p) => ({ ...p, location: null }));
    const one = drive(NOW - 30 * MIN, 1);
    expect(splitTrips([...noFix, ...one])).toEqual([]);
  });

  it("sketches a path north up inside the box, keeping its shape", () => {
    const pts = sketchPoints([UB, { latE7: UB.latE7 + 1_000_000, lonE7: UB.lonE7 }], 100, 50);
    expect(pts).toHaveLength(2);
    // Start at the bottom, end at the top, centered horizontally.
    expect(pts[0]?.y).toBeCloseTo(50);
    expect(pts[1]?.y).toBeCloseTo(0);
    expect(pts[0]?.x).toBeCloseTo(pts[1]?.x ?? -1);
    for (const p of pts) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(100);
    }
    expect(sketchPoints([], 100, 50)).toEqual([]);
    expect(sketchPoints([UB], 0, 50)).toEqual([]);
  });

  it("lists routes only with location consent", () => {
    const points = drive(NOW - 30 * MIN, 3);
    expect(buildHistoryView(points, true)).toMatchObject({ tripsMissing: null });
    expect(buildHistoryView(points, true).trips).toHaveLength(1);
    const without = buildHistoryView(points, false);
    expect(without.trips).toEqual([]);
    expect(without.tripsMissing).toBe("no_consent");
    expect(without.voltage.v).toHaveLength(3);
    expect(buildHistoryView([sample(NOW)], true).tripsMissing).toBe("no_trips");
  });

  it("merges two runs without duplicate samples", () => {
    const a = [sample(1), sample(2)];
    const b = [sample(2), sample(3)];
    expect(mergePoints(b, a).map((p) => p.ts)).toEqual([1, 2, 3]);
  });
});

function page(points: Telemetry[], nextCursor: string | null = null): Promise<TelemetryPage> {
  return Promise.resolve({ points, nextCursor });
}

function rangeApi(impl: (id: string, q: TelemetryRangeQuery) => Promise<TelemetryPage>) {
  return { telemetryRange: vi.fn<TelematicsApi["telemetryRange"]>((id, q) => impl(id, q)) };
}

describe("history store", () => {
  it("loads the last day newest-first and pages with the cursor", async () => {
    const api = rangeApi((_id, q) =>
      q.cursor === undefined ? page([sample(NOW - 2 * MIN)], "1.1") : page([sample(NOW - MIN)]),
    );
    const store = createHistoryStore({ api, now: () => NOW });
    const pending = store.getState().load("D1");
    expect(store.getState()).toMatchObject({ deviceId: "D1", status: "loading" });
    await pending;
    expect(store.getState()).toMatchObject({
      status: "ready",
      loadedFrom: NOW + 1 - HISTORY_CHUNK_MS,
      truncated: false,
      canLoadOlder: true,
    });
    expect(store.getState().points.map((p) => p.ts)).toEqual([NOW - 2 * MIN, NOW - MIN]);
    expect(api.telemetryRange).toHaveBeenNthCalledWith(1, "D1", {
      from: NOW + 1 - HISTORY_CHUNK_MS,
      to: NOW + 1,
      limit: HISTORY_PAGE,
    });
    expect(api.telemetryRange).toHaveBeenNthCalledWith(2, "D1", {
      from: NOW + 1 - HISTORY_CHUNK_MS,
      to: NOW + 1,
      limit: HISTORY_PAGE,
      cursor: "1.1",
    });
  });

  it("loads older days in front and stops at the maximum age", async () => {
    const api = rangeApi((_id, q) => page([sample(q.from + 1000)]));
    const store = createHistoryStore({ api, now: () => NOW });
    await store.getState().load("D1");
    await store.getState().loadOlder();
    const first = NOW + 1 - HISTORY_CHUNK_MS;
    expect(api.telemetryRange).toHaveBeenLastCalledWith("D1", {
      from: first - HISTORY_CHUNK_MS,
      to: first,
      limit: HISTORY_PAGE,
    });
    expect(store.getState().points.map((p) => p.ts)).toEqual([first - HISTORY_CHUNK_MS + 1000, first + 1000]);
    for (let i = 0; i < 40; i++) await store.getState().loadOlder();
    expect(store.getState().canLoadOlder).toBe(false);
    expect(store.getState().loadedFrom).toBeLessThanOrEqual(NOW - HISTORY_MAX_AGE_MS);
    expect(store.getState().loadedFrom).toBeGreaterThan(NOW - HISTORY_MAX_AGE_MS - HISTORY_CHUNK_MS);
  });

  it("stops a day at the point cap and says it was cut", async () => {
    let n = 0;
    const api = rangeApi(() => {
      const points = Array.from({ length: HISTORY_PAGE }, () => sample(NOW - 10 * HISTORY_PAGE + n++));
      return page(points, "9.9");
    });
    const store = createHistoryStore({ api, now: () => NOW });
    await store.getState().load("D1");
    expect(store.getState().points).toHaveLength(HISTORY_CHUNK_MAX_POINTS);
    expect(store.getState().truncated).toBe(true);
    expect(api.telemetryRange).toHaveBeenCalledTimes(HISTORY_CHUNK_MAX_POINTS / HISTORY_PAGE);
  });

  it("drops a slow answer for another device and reports errors", async () => {
    let release: (p: TelemetryPage) => void = () => undefined;
    const api = rangeApi((id) =>
      id === "OLD"
        ? new Promise<TelemetryPage>((r) => {
            release = r;
          })
        : id === "BAD"
          ? Promise.reject(new ApiError("network"))
          : page([sample(NOW)]),
    );
    const store = createHistoryStore({ api, now: () => NOW });
    const old = store.getState().load("OLD");
    await store.getState().load("D2");
    release({ points: [sample(NOW - 5 * MIN), sample(NOW - 4 * MIN)], nextCursor: null });
    await old;
    expect(store.getState().deviceId).toBe("D2");
    expect(store.getState().points).toHaveLength(1);

    await store.getState().load("BAD");
    expect(store.getState()).toMatchObject({ status: "error", error: "network" });
    store.getState().clear();
    expect(store.getState()).toMatchObject({ deviceId: null, status: "idle", points: [] });
  });
});
