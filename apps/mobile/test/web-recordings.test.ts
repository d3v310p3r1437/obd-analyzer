import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { createIdbLibrary, createIdbRecorder, openRecordingsDb } from "../src/live/idb-recordings";

describe("IndexedDB recordings (web)", () => {
  it("records, lists, loads and removes sessions without the VIN", async () => {
    const db = openRecordingsDb(indexedDB);
    const recorder = createIdbRecorder(() => db);
    const library = createIdbLibrary(() => db);
    const id = await recorder.start({ vehicleId: "veh-1", pids: [12, 13], hz: 2, startedAt: 1000 });
    await recorder.append(id, [
      { t: 1100, ecu: "7E8", pid: 12, field: "rpm", value: 800 },
      { t: 1000, ecu: "7E8", pid: 13, field: "speed", value: 0 },
    ]);
    await recorder.stop(id, 2000);
    const id2 = await recorder.start({ vehicleId: null, pids: [5], hz: 1, startedAt: 3000 });

    const list = await library.list();
    expect(list.map((r) => r.id)).toEqual([id2, id]);
    expect(list[1]).toMatchObject({ vehicleId: "veh-1", endedAt: 2000, pids: [12, 13], sampleCount: 2 });

    const loaded = await library.load(id);
    expect(loaded?.samples.map((s) => s.t)).toEqual([1000, 1100]);
    expect(JSON.stringify(loaded)).not.toContain("recordingId");

    await library.remove(id);
    expect(await library.load(id)).toBeNull();
    expect((await library.list()).map((r) => r.id)).toEqual([id2]);
  });
});
