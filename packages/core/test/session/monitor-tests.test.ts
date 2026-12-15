import { afterEach, describe, expect, it, vi } from "vitest";
import { DiagnosticSession, TransportAbortError } from "../../src/index.js";
import { FakeRequester, busError } from "./fake-requester.js";

const CAN_CAR = {
  // 7E8: MIDs 01 02 (+20) -> 21 (+40) -> none. 7E9: MID 02 only.
  "0600": ["7E8:4600C0000001", "7E9:460040000000"],
  "0620": ["7E8:462080000001"],
  "0640": ["7E8:464000000000"],
  "0601": ["7E8:4601" + "01" + "0B01C200000384", "7E9:7F0631"],
  "0602": ["7E8:4602" + "07" + "0B005000000064" + "02" + "08" + "0B032000C80320", "7E9:7F0622"],
  "0621": ["7E8:4621" + "80" + "81FFF6FFEC0000"],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("DiagnosticSession.readMonitorTests", () => {
  it("follows the supported-MID chain and reads each supported MID per ECU", async () => {
    const r = new FakeRequester(CAN_CAR);
    const res = await new DiagnosticSession(r, { minIntervalMs: 0 }).readMonitorTests();
    expect(r.requests).toEqual(["0600", "0620", "0640", "0601", "0602", "0621"]);
    expect(res.errors).toEqual([]);
    expect(res.ecus.map((e) => [e.ecu, e.supportedMids])).toEqual([
      ["7E8", [0x01, 0x02, 0x21]],
      ["7E9", [0x02]],
    ]);
    const ecm = res.ecus[0]!;
    expect(
      ecm.tests.map((t) => [t.monitor.key, t.test.key, t.value, t.min, t.max, t.unit, t.passed]),
    ).toEqual([
      ["o2_b1s1", "rich_to_lean_threshold", 0.45, 0, 0.9, "V", true],
      ["o2_b1s2", "min_voltage", 0.08, 0, 0.1, "V", true],
      ["o2_b1s2", "max_voltage", 0.8, 0.2, 0.8, "V", true],
      ["catalyst_b1", "tid_80", -10, -20, 0, "count", true],
    ]);
    expect(res.ecus[1]!.issues).toEqual([{ mid: 0x02, negativeResponse: 0x22 }]);
  });

  it("only sends Mode 06", async () => {
    const r = new FakeRequester(CAN_CAR);
    await new DiagnosticSession(r, { minIntervalMs: 0 }).readMonitorTests();
    expect(new Set(r.requests.map((q) => q.slice(0, 2)))).toEqual(new Set(["06"]));
  });

  it("reads only the requested MIDs", async () => {
    const r = new FakeRequester(CAN_CAR);
    const res = await new DiagnosticSession(r, { minIntervalMs: 0 }).readMonitorTests({ mids: [0x21, 0x99] });
    expect(r.requests).toEqual(["0600", "0620", "0640", "0621"]);
    expect(res.ecus[0]!.tests.map((t) => t.monitor.mid)).toEqual([0x21]);
  });

  it("records a failing request and carries on", async () => {
    const r = new FakeRequester({ ...CAN_CAR, "0602": busError() });
    const res = await new DiagnosticSession(r, { minIntervalMs: 0 }).readMonitorTests();
    expect(res.errors).toEqual([{ step: "mode06_02", code: "BUS_BUSY", message: "BUS BUSY" }]);
    expect(res.ecus[0]!.tests.map((t) => t.monitor.mid)).toEqual([0x01, 0x21]);
  });

  it("returns nothing when Mode 06 is not answered", async () => {
    const r = new FakeRequester({});
    const res = await new DiagnosticSession(r, { minIntervalMs: 0 }).readMonitorTests();
    expect(r.requests).toEqual(["0600"]);
    expect(res).toEqual({ ecus: [], errors: [] });
  });

  it("stops the chain when the first bitmap request fails", async () => {
    const r = new FakeRequester({ "0600": busError() });
    const res = await new DiagnosticSession(r, { minIntervalMs: 0 }).readMonitorTests();
    expect(r.requests).toEqual(["0600"]);
    expect(res.errors.map((e) => e.step)).toEqual(["mode06_00"]);
  });

  it("keeps non-CAN answers raw", async () => {
    const r = new FakeRequester({ "0600": ["10:4600C0000000"], "0601": ["10:46010101230456"] }, 3);
    const res = await new DiagnosticSession(r, { minIntervalMs: 0 }).readMonitorTests();
    expect(r.requests).toEqual(["0600", "0601", "0602"]);
    expect(res.ecus).toHaveLength(1);
    expect(res.ecus[0]!.tests).toEqual([]);
    expect(res.ecus[0]!.rawRecords.map((x) => x.tid)).toEqual([0x01]);
  });

  it("throws when already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const s = new DiagnosticSession(new FakeRequester(CAN_CAR), { minIntervalMs: 0 });
    await expect(s.readMonitorTests({ signal: ac.signal })).rejects.toBeInstanceOf(TransportAbortError);
  });

  it("is paced at 10 requests per second", async () => {
    vi.useFakeTimers();
    const r = new FakeRequester(CAN_CAR);
    const p = new DiagnosticSession(r).readMonitorTests();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.requests).toEqual(["0600"]);
    await vi.advanceTimersByTimeAsync(99);
    expect(r.requests).toEqual(["0600"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.requests).toEqual(["0600", "0620"]);
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(r.requests).toHaveLength(6);
  });
});
