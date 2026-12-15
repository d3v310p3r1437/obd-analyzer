import { describe, expect, it } from "vitest";
import { decodeSharePayload } from "../src/engineering/share-payload";
import { createEngineeringStore, type EngineeringDeps } from "../src/engineering/engineering-store";
import type { RecordingLibrary, RecordingSummary } from "../src/live/sqlite-library";
import type { RecordedSample } from "../src/live/live-store";
import { createSettingsStore } from "../src/store/settings";

const summary = (id: number, over: Partial<RecordingSummary> = {}): RecordingSummary => ({
  id,
  vehicleId: "veh_1",
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_010_000,
  hz: 2,
  pids: [0x0c],
  sampleCount: 3,
  ...over,
});

const SAMPLES: RecordedSample[] = [
  { t: 1_700_000_000_000, ecu: "7E8", pid: 0x0c, field: "value", value: 700 },
  { t: 1_700_000_005_000, ecu: "7E8", pid: 0x0c, field: "value", value: 900 },
  { t: 1_700_000_010_000, ecu: "7E8", pid: 0x0c, field: "value", value: 1100 },
];

function fakeLibrary(): RecordingLibrary & { calls: string[]; items: RecordingSummary[] } {
  const items = [summary(2), summary(1, { startedAt: 1_600_000_000_000 })];
  const calls: string[] = [];
  return {
    calls,
    items,
    async list() {
      calls.push("list");
      return [...items];
    },
    async load(id) {
      calls.push(`load:${id}`);
      const s = items.find((i) => i.id === id);
      return s ? { summary: s, samples: SAMPLES } : null;
    },
    async remove(id) {
      calls.push(`remove:${id}`);
      const i = items.findIndex((x) => x.id === id);
      if (i >= 0) items.splice(i, 1);
    },
  };
}

function setup(over: Partial<EngineeringDeps> = {}) {
  const settings = createSettingsStore();
  const library = fakeLibrary();
  const shared: { name: string; csv: string }[] = [];
  let now = 0;
  const store = createEngineeringStore({
    isEnabled: () => settings.getState().engineerMode,
    library,
    unitOf: () => "rpm",
    describe: () => ({ name: "Engine speed", unit: "rpm" }),
    shareCsv: async (name, csv) => void shared.push({ name, csv }),
    getLiveSeries: () => ({ "7E8:12:value": { t: [1000, 2000], v: [650, 660], unit: "rpm" } }),
    getActiveRecordingId: () => null,
    getShareInput: () => ({
      at: 1_700_000_000_000,
      vin: "JTDKB20U793123456",
      protocol: "ISO 15765-4 (CAN 11/500)",
      dtcs: [{ code: "P0301", kind: "stored", ecu: "7E8" }],
      values: [{ pid: 0x0c, field: "value", value: 700, unit: "rpm" }],
    }),
    now: () => now,
    ...over,
  });
  return { settings, library, shared, store, setNow: (t: number) => (now = t) };
}

describe("engineering store: gating", () => {
  it("does nothing while engineer mode is off (default)", async () => {
    const { store, library, shared, settings } = setup();
    expect(settings.getState().engineerMode).toBe(false);
    await store.getState().loadRecordings();
    await store.getState().openReplay(1);
    await store.getState().exportRecording(1);
    await store.getState().exportLive();
    await store.getState().deleteRecording(1);
    store.getState().buildQr();
    expect(library.calls).toEqual([]);
    expect(shared).toEqual([]);
    expect(store.getState()).toMatchObject({ recordings: [], replay: null, qrText: null, error: "disabled" });
  });

  it("clears replay and QR state when engineer mode is switched off", async () => {
    const { store, settings } = setup();
    settings.getState().setEngineerMode(true);
    await store.getState().openReplay(1);
    store.getState().buildQr();
    expect(store.getState().replay).not.toBeNull();
    expect(store.getState().qrText).not.toBeNull();
    settings.getState().setEngineerMode(false);
    store.getState().onEngineerModeChanged(false);
    expect(store.getState()).toMatchObject({ replay: null, qrText: null, recordings: [] });
  });
});

describe("engineering store: recordings", () => {
  it("lists, replays (time-scaled) and deletes recordings", async () => {
    const { store, settings, library, setNow } = setup();
    settings.getState().setEngineerMode(true);
    await store.getState().loadRecordings();
    expect(store.getState().recordings.map((r) => r.id)).toEqual([2, 1]);

    await store.getState().openReplay(2);
    const replay = store.getState().replay!;
    expect(replay.summary.id).toBe(2);
    expect(replay.data.durationMs).toBe(10_000);
    expect(store.getState().replaySeries()["7E8:12:value"]?.v).toEqual([700]);

    setNow(100);
    store.getState().play();
    store.getState().setSpeed(2);
    setNow(2600);
    store.getState().tick();
    expect(store.getState().clock.positionMs).toBe(5000);
    expect(store.getState().replaySeries()["7E8:12:value"]?.v).toEqual([700, 900]);
    store.getState().pause();
    store.getState().seek(10_000);
    expect(store.getState().replaySeries()["7E8:12:value"]?.v).toEqual([700, 900, 1100]);

    await store.getState().deleteRecording(2);
    expect(library.calls).toContain("remove:2");
    expect(store.getState().replay).toBeNull();
    expect(store.getState().recordings.map((r) => r.id)).toEqual([1]);
  });

  it("refuses to delete or export the recording that is still being written", async () => {
    const { store, settings, library, shared } = setup({ getActiveRecordingId: () => 2 });
    settings.getState().setEngineerMode(true);
    await store.getState().deleteRecording(2);
    await store.getState().exportRecording(2);
    expect(library.calls).toEqual([]);
    expect(shared).toEqual([]);
    expect(store.getState().error).toBe("recording_active");
  });

  it("reports a missing recording", async () => {
    const { store, settings } = setup();
    settings.getState().setEngineerMode(true);
    await store.getState().openReplay(99);
    expect(store.getState()).toMatchObject({ replay: null, error: "not_found" });
  });
});

describe("engineering store: CSV and QR", () => {
  it("exports a recording and the live buffer as CSV files", async () => {
    const { store, settings, shared } = setup();
    settings.getState().setEngineerMode(true);
    await store.getState().exportRecording(1);
    await store.getState().exportLive();
    expect(shared).toHaveLength(2);
    expect(shared[0]!.name).toBe("obda-recording-2020-09-13T12-26-40-000Z.csv");
    expect(shared[0]!.csv.split("\r\n")[0]).toBe("﻿time_iso,elapsed_ms,7E8 0C Engine speed [rpm]");
    expect(shared[0]!.csv.split("\r\n")).toHaveLength(5);
    expect(shared[1]!.name).toMatch(/^obda-live-.*\.csv$/);
    expect(shared[1]!.csv).toContain(",650\r\n");
    expect(store.getState().exportStatus).toBe("done");
  });

  it("reports an export failure", async () => {
    const { store, settings } = setup({
      shareCsv: async () => {
        throw new Error("no sharing");
      },
    });
    settings.getState().setEngineerMode(true);
    await store.getState().exportLive();
    expect(store.getState()).toMatchObject({ exportStatus: "error", error: "export_failed" });
  });

  it("refuses to export an empty live buffer", async () => {
    const { store, settings, shared } = setup({ getLiveSeries: () => ({}) });
    settings.getState().setEngineerMode(true);
    await store.getState().exportLive();
    expect(shared).toEqual([]);
    expect(store.getState().error).toBe("no_data");
  });

  it("builds the QR text with a masked VIN only", () => {
    const { store, settings } = setup();
    settings.getState().setEngineerMode(true);
    store.getState().buildQr();
    const text = store.getState().qrText!;
    expect(text).not.toContain("JTDKB20U793123456");
    const decoded = decodeSharePayload(text);
    expect(decoded.ok && decoded.payload.vin6).toBe("123456");
    expect(decoded.ok && decoded.payload.dtc).toEqual([["P0301", "s", "7E8"]]);
    expect(store.getState().qrPayload?.vin6).toBe("123456");
  });
});
