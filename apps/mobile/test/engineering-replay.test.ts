import { describe, expect, it } from "vitest";
import { cursorTime, seriesStats, sharedTimeRange, valueAt, xForTime } from "../src/engineering/chart-math";
import {
  REPLAY_SPEEDS,
  advanceClock,
  buildReplay,
  formatClock,
  initialClock,
  pauseClock,
  playClock,
  seekClock,
  seriesAt,
  setClockSpeed,
} from "../src/engineering/replay";
import type { RecordedSample } from "../src/live/live-store";

const s = (t: number, pid: number, value: number, field = "value", ecu = "7E8"): RecordedSample => ({
  t,
  ecu,
  pid,
  field,
  value,
});
const unitOf = (pid: number) => (pid === 0x0c ? "rpm" : "km/h");

describe("replay data", () => {
  const samples = [
    s(1500, 0x0d, 10),
    s(1000, 0x0c, 700),
    s(2000, 0x0c, 900),
    s(3000, 0x0c, 1100),
    s(2500, 0x0d, 20),
  ];

  it("sorts samples by time and measures the duration from the recording start", () => {
    const r = buildReplay(samples, { startedAt: 900, unitOf });
    expect(r.t0).toBe(900);
    expect(r.durationMs).toBe(2100);
    expect(r.keys).toEqual(["7E8:12:value", "7E8:13:value"]);
  });

  it("uses the first sample as start when the recording start is unknown, empty input is 0 ms", () => {
    expect(buildReplay(samples, { unitOf }).t0).toBe(1000);
    expect(buildReplay([], { unitOf })).toMatchObject({ durationMs: 0, keys: [] });
  });

  it("shows the points up to the playback position, in live-store series shape", () => {
    const r = buildReplay(samples, { startedAt: 1000, unitOf });
    expect(seriesAt(r, 0)).toEqual({
      "7E8:12:value": { t: [1000], v: [700], unit: "rpm" },
      "7E8:13:value": { t: [], v: [], unit: "km/h" },
    });
    expect(seriesAt(r, 1500)).toEqual({
      "7E8:12:value": { t: [1000, 2000], v: [700, 900], unit: "rpm" },
      "7E8:13:value": { t: [1500, 2500], v: [10, 20], unit: "km/h" },
    });
    expect(seriesAt(r, 99_999)["7E8:12:value"]?.v).toEqual([700, 900, 1100]);
  });

  it("keeps a sliding window of the last points", () => {
    const many = Array.from({ length: 50 }, (_, i) => s(i * 100, 0x0c, i));
    const r = buildReplay(many, { unitOf });
    const view = seriesAt(r, 4900, 10)["7E8:12:value"]!;
    expect(view.v).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 48, 49]);
  });
});

describe("replay clock (time-scaled)", () => {
  it("advances with wall time times the speed and stops at the end", () => {
    let c = playClock(initialClock(), 0, 10_000);
    c = advanceClock(c, 1000, 10_000);
    expect(c.positionMs).toBe(1000);
    c = setClockSpeed(c, 4, 1000, 10_000);
    c = advanceClock(c, 2000, 10_000);
    expect(c.positionMs).toBe(5000);
    c = advanceClock(c, 5000, 10_000);
    expect(c).toMatchObject({ positionMs: 10_000, playing: false });
  });

  it("does not move while paused; play at the end restarts from zero", () => {
    let c = playClock(initialClock(), 0, 3000);
    c = pauseClock(c, 500, 3000);
    expect(c).toMatchObject({ positionMs: 500, playing: false });
    c = advanceClock(c, 2500, 3000);
    expect(c.positionMs).toBe(500);
    c = seekClock(c, 3000, 2500, 3000);
    c = playClock(c, 2600, 3000);
    expect(c).toMatchObject({ positionMs: 0, playing: true });
  });

  it("clamps seeks and ignores time going backwards and unknown speeds", () => {
    let c = seekClock(initialClock(), -50, 0, 1000);
    expect(c.positionMs).toBe(0);
    c = seekClock(c, 5000, 0, 1000);
    expect(c.positionMs).toBe(1000);
    c = playClock(seekClock(c, 0, 100, 1000), 100, 1000);
    c = advanceClock(c, 50, 1000);
    expect(c.positionMs).toBe(0);
    expect(setClockSpeed(c, 3, 50, 1000).speed).toBe(1);
    expect(REPLAY_SPEEDS).toEqual([1, 2, 4, 8]);
  });
});

describe("formatClock", () => {
  it("formats positions and lengths", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(61_999)).toBe("1:01");
    expect(formatClock(3_725_000)).toBe("1:02:05");
    expect(formatClock(-5)).toBe("0:00");
  });
});

describe("chart math", () => {
  const a = { t: [1000, 2000, 3000], v: [1, 5, -2], unit: "V" };
  const b = { t: [1500, 4000], v: [10, 20], unit: "A" };

  it("finds the time range shared by all charts", () => {
    expect(sharedTimeRange([a, b])).toEqual({ start: 1000, end: 4000 });
    expect(sharedTimeRange([{ t: [], v: [], unit: "" }])).toBeNull();
    expect(sharedTimeRange([{ t: [5], v: [1], unit: "" }])).toEqual({ start: 5, end: 6 });
  });

  it("reads the value at a time (last point at or before it)", () => {
    expect(valueAt(a, 999)).toBeNull();
    expect(valueAt(a, 1000)).toBe(1);
    expect(valueAt(a, 2999)).toBe(5);
    expect(valueAt(a, 10_000)).toBe(-2);
  });

  it("computes min, max and the current value", () => {
    expect(seriesStats(a)).toEqual({ min: -2, max: 5, last: -2 });
    expect(seriesStats({ t: [], v: [], unit: "" })).toBeNull();
  });

  it("maps between screen x and time on the shared axis", () => {
    const range = { start: 1000, end: 3000 };
    expect(cursorTime(0, 200, range)).toBe(1000);
    expect(cursorTime(100, 200, range)).toBe(2000);
    expect(cursorTime(500, 200, range)).toBe(3000);
    expect(cursorTime(-5, 200, range)).toBe(1000);
    expect(xForTime(2500, 200, range)).toBe(150);
  });
});
