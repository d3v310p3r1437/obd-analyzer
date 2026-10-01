import { describe, expect, it } from "vitest";
import { DiagnosticSession, ElmDriver, WriteGate, type ClearDtcsOptions } from "../../src/index.js";
import { fakeElm } from "../elm/fake-elm.js";
import { FakeRequester } from "./fake-requester.js";

const STOPPED = {
  "010C": ["7E8:410C0000"],
  "010D": ["7E8:410D00"],
  "04": ["7E8:44", "7E9:44"],
};

const OK: ClearDtcsOptions = { userConfirmed: true, liveWritesEnabled: true, isSimulator: false };

function session(script: Record<string, string[]>, gate = new WriteGate()) {
  const r = new FakeRequester(script);
  return { r, gate, s: new DiagnosticSession(r, { minIntervalMs: 0, writeGate: gate }) };
}

describe("WriteGate", () => {
  it("is closed by default, allows exactly the opened number of writes within the window", () => {
    let t = 0;
    const g = new WriteGate(() => t);
    expect(g.tryConsume()).toBe(false);
    g.open(1, 5000);
    expect(g.tryConsume()).toBe(true);
    expect(g.tryConsume()).toBe(false);
    g.open(1, 5000);
    t = 5001;
    expect(g.tryConsume()).toBe(false);
  });

  it("close() revokes an open window", () => {
    const g = new WriteGate();
    g.open(2, 5000);
    g.close();
    expect(g.tryConsume()).toBe(false);
  });
});

describe("ElmDriver + WriteGate", () => {
  it("blocks 04 while the gate is closed and lets one request through when opened", async () => {
    const t = fakeElm({ responses: { "0100": "7E8 06 41 00 BE 1F A8 13", "04": "7E8 01 44" } });
    await t.open();
    const gate = new WriteGate();
    const d = new ElmDriver(t, { timeoutMs: 1000, writeGate: gate });
    await d.initialize();
    await expect(d.request("04")).rejects.toMatchObject({ code: "WRITE_BLOCKED" });
    gate.open(1, 5000);
    await expect(d.request("04")).resolves.toHaveLength(1);
    await expect(d.request("04")).rejects.toMatchObject({ code: "WRITE_BLOCKED" });
  });
});

describe("DiagnosticSession.clearDtcs", () => {
  it("clears when every precondition holds", async () => {
    const { r, gate, s } = session(STOPPED);
    const res = await s.clearDtcs(OK);
    expect(res).toEqual({
      ok: true,
      results: [
        { ecu: "7E8", cleared: true },
        { ecu: "7E9", cleared: true },
      ],
    });
    expect(r.requests).toEqual(["010C", "010D", "04"]);
    expect(gate.tryConsume()).toBe(false); // gate closed again
  });

  it.each<[string, Partial<ClearDtcsOptions>, Record<string, string[]>, string]>([
    ["user did not confirm", { userConfirmed: false }, STOPPED, "not_confirmed"],
    ["live writes disabled on a real vehicle", { liveWritesEnabled: false }, STOPPED, "live_writes_disabled"],
    ["engine running", {}, { ...STOPPED, "010C": ["7E8:410C1AF8"] }, "engine_running"],
    ["vehicle moving", {}, { ...STOPPED, "010D": ["7E8:410D05"] }, "vehicle_moving"],
    ["rpm unknown (fail-safe)", {}, { ...STOPPED, "010C": [] }, "precondition_unknown"],
    ["speed unknown (fail-safe)", {}, { ...STOPPED, "010D": [] }, "precondition_unknown"],
  ])("refuses: %s", async (_name, opts, script, reason) => {
    const { r, s } = session(script);
    const res = await s.clearDtcs({ ...OK, ...opts });
    expect(res).toEqual({ ok: false, reason });
    expect(r.requests).not.toContain("04");
  });

  it("allows the simulator without the live flag", async () => {
    const { s } = session(STOPPED);
    expect((await s.clearDtcs({ ...OK, liveWritesEnabled: false, isSimulator: true })).ok).toBe(true);
  });

  it("refuses without a write gate", async () => {
    const r = new FakeRequester(STOPPED);
    const s = new DiagnosticSession(r, { minIntervalMs: 0 });
    expect(await s.clearDtcs(OK)).toEqual({ ok: false, reason: "no_write_gate" });
  });

  it("reports per-ECU refusals (e.g. NRC 0x22 conditions not correct)", async () => {
    const { s } = session({ ...STOPPED, "04": ["7E8:44", "7E9:7F0422"] });
    expect(await s.clearDtcs(OK)).toEqual({
      ok: true,
      results: [
        { ecu: "7E8", cleared: true },
        { ecu: "7E9", cleared: false, negativeResponse: 0x22 },
      ],
    });
  });

  it("closes the gate even when the clear request fails", async () => {
    const r = new FakeRequester(STOPPED);
    const gate = new WriteGate();
    const failing = {
      protocol: r.protocol,
      request: async (q: Uint8Array | string) =>
        String(q) === "04" ? Promise.reject(new Error("BUS BUSY")) : r.request(q),
    };
    const s = new DiagnosticSession(failing, { minIntervalMs: 0, writeGate: gate });
    await expect(s.clearDtcs(OK)).rejects.toThrow("BUS BUSY");
    expect(gate.tryConsume()).toBe(false);
  });
});
