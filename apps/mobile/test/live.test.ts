import { decodePid, hexToBytes, type PidSample } from "@obda/core";
import { describe, expect, it } from "vitest";
import {
  createLiveStore,
  MAX_SELECTED,
  SERIES_LENGTH,
  type LiveStreamer,
  type Recorder,
} from "../src/live/live-store";
import { createSqliteRecorder, type SqlExecutor } from "../src/live/sqlite-recorder";

const sample = (t: number, pid: number, data: string, ecu = "7E8"): PidSample => ({
  t,
  ecu,
  pid: decodePid(pid, hexToBytes(data)),
});

/** Streams a fixed list of samples, then waits until aborted (like a live stream). */
function streamer(
  samples: PidSample[],
  supported = [0x05, 0x0c, 0x0d, 0x11],
): LiveStreamer & { calls: { pids: number[]; hz: number }[] } {
  const calls: { pids: number[]; hz: number }[] = [];
  return {
    calls,
    readSupportedPids: async () => ({ ecus: ["7E8"], pids: [0x01, ...supported, 0x20] }),
    async *streamPids(pids, { hz, signal }) {
      calls.push({ pids, hz });
      for (const s of samples) yield s;
      await new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  };
}

function memoryRecorder(): Recorder & { rows: unknown[]; meta: unknown[]; stopped: number[] } {
  const rows: unknown[] = [];
  const meta: unknown[] = [];
  const stopped: number[] = [];
  return {
    rows,
    meta,
    stopped,
    start: async (m) => (meta.push(m), 42),
    append: async (_id, samples) => void rows.push(...samples),
    stop: async (id) => void stopped.push(id),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("live store", () => {
  it("loads supported PIDs (without bitmap PIDs and monitor status)", async () => {
    const store = createLiveStore({ getStreamer: () => streamer([]) });
    await store.getState().loadSupported();
    expect(store.getState().supported).toEqual([0x05, 0x0c, 0x0d, 0x11]);
  });

  it("limits the selection", () => {
    const store = createLiveStore({ getStreamer: () => streamer([]) });
    for (let pid = 1; pid <= MAX_SELECTED + 2; pid++) store.getState().toggle(pid === 0x20 ? 0x21 : pid);
    expect(store.getState().selected).toHaveLength(MAX_SELECTED);
    store.getState().toggle(1);
    expect(store.getState().selected).not.toContain(1);
  });

  it("streams samples into latest values and numeric series, stops on demand", async () => {
    const s = streamer([sample(1000, 0x0c, "1AF8"), sample(1100, 0x0d, "32"), sample(1200, 0x0c, "0BB8")]);
    const store = createLiveStore({ getStreamer: () => s });
    store.getState().toggle(0x0c);
    store.getState().toggle(0x0d);
    store.getState().setHz(5);
    const run = store.getState().start();
    await flush();
    expect(store.getState().status).toBe("streaming");
    expect(s.calls).toEqual([{ pids: [0x0c, 0x0d], hz: 5 }]);
    expect(store.getState().effectiveHz).toBe(5);
    expect(store.getState().latest["7E8:12"]?.pid.fields[0]?.value).toBe(750);
    expect(store.getState().series["7E8:12:value"]).toEqual({ t: [1000, 1200], v: [1726, 750], unit: "rpm" });
    await store.getState().stop();
    await run;
    expect(store.getState().status).toBe("idle");
  });

  it("keeps only the last SERIES_LENGTH points", async () => {
    const samples = Array.from({ length: SERIES_LENGTH + 5 }, (_, i) =>
      sample(i, 0x0d, (i % 200).toString(16).padStart(2, "0")),
    );
    const store = createLiveStore({ getStreamer: () => streamer(samples) });
    store.getState().toggle(0x0d);
    void store.getState().start();
    await flush();
    const series = store.getState().series["7E8:13:value"]!;
    expect(series.t).toHaveLength(SERIES_LENGTH);
    expect(series.t[0]).toBe(5);
    await store.getState().stop();
  });

  it("refuses to start without a connection or selection", async () => {
    const none = createLiveStore({ getStreamer: () => null });
    none.getState().toggle(0x0c);
    await none.getState().start();
    expect(none.getState()).toMatchObject({ status: "error", error: "not_connected" });
    const empty = createLiveStore({ getStreamer: () => streamer([]) });
    await empty.getState().start();
    expect(empty.getState()).toMatchObject({ status: "error", error: "no_selection" });
  });

  it("records numeric samples in batches and flushes on stop", async () => {
    const rec = memoryRecorder();
    const samples = Array.from({ length: 7 }, (_, i) => sample(i, 0x0c, "1AF8"));
    const store = createLiveStore({
      getStreamer: () => streamer(samples),
      recorder: rec,
      getVehicleId: () => "veh_1",
      flushEvery: 3,
    });
    store.getState().toggle(0x0c);
    await store.getState().startRecording();
    void store.getState().start();
    await flush();
    expect(rec.meta).toEqual([{ vehicleId: "veh_1", pids: [0x0c], hz: 2, startedAt: expect.any(Number) }]);
    expect(rec.rows).toHaveLength(6); // two full batches of 3
    await store.getState().stop();
    expect(rec.rows).toHaveLength(7); // remainder flushed
    expect(rec.stopped).toEqual([42]);
    expect(rec.rows[0]).toEqual({ t: 0, ecu: "7E8", pid: 0x0c, field: "value", value: 1726 });
    expect(store.getState()).toMatchObject({ recordingId: null, recordedCount: 7 });
  });
});

describe("sqlite recorder", () => {
  function fakeDb(): SqlExecutor & { statements: { sql: string; params: unknown[] }[] } {
    const statements: { sql: string; params: unknown[] }[] = [];
    let id = 0;
    return {
      statements,
      execAsync: async (sql) => void statements.push({ sql, params: [] }),
      runAsync: async (sql, params) => (
        statements.push({ sql, params }),
        { lastInsertRowId: ++id, changes: 1 }
      ),
      withTransactionAsync: async (task) => task(),
    };
  }

  it("creates the schema once, inserts a recording and its samples", async () => {
    const db = fakeDb();
    const rec = createSqliteRecorder(db);
    const id = await rec.start({ vehicleId: "veh_1", pids: [0x0c, 0x0d], hz: 5, startedAt: 1000 });
    await rec.append(id, [
      { t: 1001, ecu: "7E8", pid: 0x0c, field: "value", value: 1726 },
      { t: 1002, ecu: "7E8", pid: 0x0d, field: "value", value: 50 },
    ]);
    await rec.stop(id, 2000);
    const sql = db.statements.map((s) => s.sql.replace(/\s+/g, " ").trim());
    expect(sql[0]).toMatch(/^CREATE TABLE IF NOT EXISTS recordings/);
    expect(db.statements.find((s) => s.sql.startsWith("INSERT INTO recordings"))?.params).toEqual([
      "veh_1",
      1000,
      5,
      "[12,13]",
    ]);
    expect(db.statements.filter((s) => s.sql.startsWith("INSERT INTO samples")).map((s) => s.params)).toEqual(
      [
        [1, 1001, "7E8", 12, "value", 1726],
        [1, 1002, "7E8", 13, "value", 50],
      ],
    );
    expect(db.statements.at(-1)).toMatchObject({
      sql: "UPDATE recordings SET ended_at = ? WHERE id = ?",
      params: [2000, 1],
    });

    await rec.start({ vehicleId: null, pids: [0x0c], hz: 1, startedAt: 3000 });
    expect(db.statements.filter((s) => s.sql.includes("CREATE TABLE IF NOT EXISTS recordings"))).toHaveLength(
      1,
    );
  });
});
