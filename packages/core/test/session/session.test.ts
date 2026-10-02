import { afterEach, describe, expect, it, vi } from "vitest";
import { DiagnosticSession, effectiveHz, utf8Encode } from "../../src/index.js";
import { FakeRequester, busError } from "./fake-requester.js";

const hexOf = (s: string) => Array.from(utf8Encode(s), (b) => b.toString(16).padStart(2, "0")).join("");
const VIN = "1D4GP00R55B123456";

const CAN_CAR = {
  // supported: 01 04 05 0C 0D 20 ; next range: 21 30 31 40 ; next: 4D 4E
  "0100": ["7E8:4100" + "98180001", "7E9:4100" + "80000000"],
  "0120": ["7E8:4120" + "80018001"],
  "0140": ["7E8:4140" + "000C0000"],
  "0101": ["7E8:410100076500", "7E9:410183000000"],
  "0131": ["7E8:41310014"], // 20 km since clear
  "0130": ["7E8:413002"],
  "014E": ["7E8:414E0030"],
  "0121": ["7E8:41210000"],
  "014D": ["7E8:414D0000"],
  "0900": ["7E8:490054400000"],
  "0902": [`7E8:490201${hexOf(VIN)}`],
  "0904": [`7E8:490401${hexOf("CAL123")}${"00".repeat(10)}`],
  "0906": ["7E8:4906011791BC82"],
  "090A": [`7E8:490A01${hexOf("ECM-EngineControl")}000000`],
  "03": ["7E8:4302030104 20".replace(" ", ""), "7E9:430107 00".replace(" ", "")],
  "07": ["7E8:470101 33".replace(" ", "")],
  "0A": ["7E8:4A00"],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("DiagnosticSession.scanVehicle", () => {
  it("collects everything a first scan needs", async () => {
    const r = new FakeRequester(CAN_CAR);
    const s = new DiagnosticSession(r, { minIntervalMs: 0 });
    const scan = await s.scanVehicle();

    expect(scan.protocol?.id).toBe(6);
    expect(scan.ecus).toEqual(["7E8", "7E9"]);
    expect(scan.supportedPids).toEqual([
      0x01, 0x04, 0x05, 0x0c, 0x0d, 0x20, 0x21, 0x30, 0x31, 0x40, 0x4d, 0x4e,
    ]);
    expect(scan.readiness.map((x) => [x.ecu, x.readiness.mil, x.readiness.dtcCount])).toEqual([
      ["7E8", false, 0],
      ["7E9", true, 3],
    ]);
    expect(scan.counters).toEqual({
      distanceSinceClearKm: 20,
      warmupsSinceClear: 2,
      minutesSinceClear: 48,
      distanceWithMilKm: 0,
      minutesWithMil: 0,
    });
    expect(scan.recentClear.verdict).toBe("likely");
    expect(scan.vin).toEqual([{ ecu: "7E8", value: { vin: VIN, valid17: true } }]);
    expect(scan.calid).toEqual([{ ecu: "7E8", value: ["CAL123"] }]);
    expect(scan.cvn).toEqual([{ ecu: "7E8", value: ["1791BC82"] }]);
    expect(scan.ecuName).toEqual([
      { ecu: "7E8", value: { acronym: "ECM", name: "EngineControl", raw: "ECM-EngineControl" } },
    ]);
    expect(scan.dtcs.stored).toEqual([
      { ecu: "7E8", dtcs: ["P0301", "P0420"] },
      { ecu: "7E9", dtcs: ["P0700"] },
    ]);
    expect(scan.dtcs.pending).toEqual([{ ecu: "7E8", dtcs: ["P0133"] }]);
    expect(scan.dtcs.permanent).toEqual([{ ecu: "7E8", dtcs: [] }]);
    expect(scan.errors).toEqual([]);
  });

  it("only sends read-only services", async () => {
    const r = new FakeRequester(CAN_CAR);
    await new DiagnosticSession(r, { minIntervalMs: 0 }).scanVehicle();
    const services = new Set(r.requests.map((q) => q.slice(0, 2)));
    expect([...services].sort()).toEqual(["01", "03", "07", "09", "0A"]);
  });

  it("skips counters and Mode 09 items the vehicle does not support", async () => {
    const r = new FakeRequester({
      "0100": ["7E8:410080000000"],
      "0101": ["7E8:410100076500"],
      "0900": ["7E8:490040000000"],
    });
    const scan = await new DiagnosticSession(r, { minIntervalMs: 0 }).scanVehicle();
    expect(r.requests).not.toContain("0131");
    expect(r.requests).not.toContain("0904");
    expect(r.requests).toContain("0902");
    expect(scan.counters).toEqual({});
    expect(scan.recentClear.verdict).toBe("unlikely");
  });

  it("still asks for the VIN when Mode 09 PID 00 is not answered", async () => {
    const r = new FakeRequester({ "0100": ["7E8:410080000000"], "0902": [`7E8:490201${hexOf(VIN)}`] });
    const scan = await new DiagnosticSession(r, { minIntervalMs: 0 }).scanVehicle();
    expect(scan.vin[0]).toMatchObject({ value: { vin: VIN } });
  });

  it("records failing steps and carries on", async () => {
    const r = new FakeRequester({ ...CAN_CAR, "0902": busError(), "07": busError() });
    const scan = await new DiagnosticSession(r, { minIntervalMs: 0 }).scanVehicle();
    expect(scan.errors).toEqual([
      { step: "vin", code: "BUS_BUSY", message: "BUS BUSY" },
      { step: "dtcs_pending", code: "BUS_BUSY", message: "BUS BUSY" },
    ]);
    expect(scan.vin).toEqual([]);
    expect(scan.dtcs.stored.length).toBe(2);
  });

  it("reports no vehicle data when 0100 is unanswered", async () => {
    const scan = await new DiagnosticSession(new FakeRequester({}), { minIntervalMs: 0 }).scanVehicle();
    expect(scan.ecus).toEqual([]);
    expect(scan.supportedPids).toEqual([]);
    expect(scan.recentClear.verdict).toBe("unknown");
  });

  it("stops on abort", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      new DiagnosticSession(new FakeRequester(CAN_CAR), { minIntervalMs: 0 }).scanVehicle({
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("uses the non-CAN DTC/Mode 09 formats on K-Line", async () => {
    const r = new FakeRequester(
      { "0100": ["10:410080000000"], "03": ["10:43010101020103", "10:43010400000000"] },
      5,
    );
    const scan = await new DiagnosticSession(r, { minIntervalMs: 0 }).scanVehicle();
    expect(scan.dtcs.stored).toEqual([{ ecu: "10", dtcs: ["P0101", "P0102", "P0103", "P0104"] }]);
  });
});

describe("readSupportedPids", () => {
  it("follows the 00 -> 20 -> 40 chain and merges ECUs", async () => {
    const r = new FakeRequester(CAN_CAR);
    const result = await new DiagnosticSession(r, { minIntervalMs: 0 }).readSupportedPids();
    expect(result.ecus).toEqual(["7E8", "7E9"]);
    expect(result.pids).toEqual([0x01, 0x04, 0x05, 0x0c, 0x0d, 0x20, 0x21, 0x30, 0x31, 0x40, 0x4d, 0x4e]);
    expect(r.requests).toEqual(["0100", "0120", "0140"]);
  });

  it("empty when the vehicle does not answer", async () => {
    const result = await new DiagnosticSession(new FakeRequester({}), {
      minIntervalMs: 0,
    }).readSupportedPids();
    expect(result).toEqual({ ecus: [], pids: [] });
  });
});

describe("readFreezeFrame", () => {
  const FF = {
    // Mode 02 PID 00 frame 0: supported 02, 05, 0C, 0D
    "020000": ["7E8:42000048180000"],
    "020200": ["7E8:4202000133"],
    "020500": ["7E8:4205007B"],
    "020C00": ["7E8:420C001AF8"],
    "020D00": ["7E8:420D0032"],
  };

  it("reads the stored DTC and supported freeze-frame PIDs per ECU", async () => {
    const r = new FakeRequester(FF);
    const frames = await new DiagnosticSession(r, { minIntervalMs: 0 }).readFreezeFrame();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ ecu: "7E8", frame: 0, dtc: "P0133" });
    expect(frames[0]!.pids.map((p) => [p.key, p.fields[0]?.value])).toEqual([
      ["coolant_temp", 83],
      ["engine_rpm", 1726],
      ["vehicle_speed", 50],
    ]);
    expect(r.requests).toEqual(["020000", "020200", "020500", "020C00", "020D00"]);
  });

  it("returns [] when no freeze frame is stored", async () => {
    const frames = await new DiagnosticSession(new FakeRequester({}), { minIntervalMs: 0 }).readFreezeFrame();
    expect(frames).toEqual([]);
  });

  it("limits the number of PIDs read", async () => {
    const r = new FakeRequester({ "020000": ["7E8:420000FFFFFFFE"] });
    await new DiagnosticSession(r, { minIntervalMs: 0 }).readFreezeFrame({ maxPids: 3 });
    expect(r.requests).toEqual(["020000", "020200", "020100", "020300", "020400"]);
  });
});

describe("rate limiting (SECURITY.md: at most 10 requests per second)", () => {
  it("spaces requests by minIntervalMs (default 100 ms)", async () => {
    vi.useFakeTimers();
    const r = new FakeRequester({ "03": [], "07": [], "0A": [] });
    const s = new DiagnosticSession(r);
    const p = s.readAllDtcs();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.requests).toEqual(["03"]);
    await vi.advanceTimersByTimeAsync(99);
    expect(r.requests).toEqual(["03"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.requests).toEqual(["03", "07"]);
    await vi.advanceTimersByTimeAsync(100);
    await p;
    expect(r.requests).toEqual(["03", "07", "0A"]);
  });

  it("refuses intervals below 100 ms except 0 for tests", () => {
    expect(() => new DiagnosticSession(new FakeRequester({}), { minIntervalMs: 50 })).toThrow(RangeError);
  });
});

describe("streamPids", () => {
  it("batches up to 6 PIDs per request on CAN and yields decoded samples", async () => {
    const r = new FakeRequester({
      "010C0D05": ["7E8:410C1AF80D32057B"],
    });
    const s = new DiagnosticSession(r, { minIntervalMs: 0 });
    const ac = new AbortController();
    const samples = [];
    for await (const sample of s.streamPids([0x0c, 0x0d, 0x05], { hz: 10, signal: ac.signal })) {
      samples.push(sample);
      if (samples.length === 6) ac.abort();
    }
    expect(samples.slice(0, 3).map((x) => [x.ecu, x.pid.key, x.pid.fields[0]?.value])).toEqual([
      ["7E8", "engine_rpm", 1726],
      ["7E8", "vehicle_speed", 50],
      ["7E8", "coolant_temp", 83],
    ]);
    expect(samples[3]!.t).toBeGreaterThanOrEqual(samples[0]!.t);
    expect(new Set(r.requests)).toEqual(new Set(["010C0D05"]));
  });

  it("uses one PID per request on K-Line", async () => {
    const r = new FakeRequester({ "010C": ["10:410C1AF8"], "010D": ["10:410D32"] }, 5);
    const s = new DiagnosticSession(r, { minIntervalMs: 0 });
    const ac = new AbortController();
    let n = 0;
    for await (const _ of s.streamPids([0x0c, 0x0d], { hz: 5, signal: ac.signal })) {
      if (++n === 2) ac.abort();
    }
    expect(r.requests.slice(0, 2)).toEqual(["010C", "010D"]);
  });

  it("validates arguments", async () => {
    const s = new DiagnosticSession(new FakeRequester({}), { minIntervalMs: 0 });
    const run = async (pids: number[], hz: number) => {
      for await (const _ of s.streamPids(pids, { hz })) break;
    };
    await expect(run([0x0c], 0)).rejects.toThrow(RangeError);
    await expect(run([0x0c], 11)).rejects.toThrow(RangeError);
    await expect(run([], 1)).rejects.toThrow(RangeError);
    await expect(run([0x20], 1)).rejects.toThrow(RangeError);
    await expect(run([0x100], 1)).rejects.toThrow(RangeError);
  });

  it("stops quietly when aborted while waiting", async () => {
    const r = new FakeRequester({ "010C": ["7E8:410C1AF8"] });
    const s = new DiagnosticSession(r, { minIntervalMs: 0 });
    const ac = new AbortController();
    const got: number[] = [];
    for await (const sample of s.streamPids([0x0c], { hz: 1, signal: ac.signal })) {
      got.push(sample.pid.pid);
      setTimeout(() => ac.abort(), 10);
    }
    expect(got).toEqual([0x0c]);
  });
});

describe("effectiveHz", () => {
  it("keeps the request rate at or below 10/s", () => {
    expect(effectiveHz(3, true, 10)).toBe(10);
    expect(effectiveHz(8, true, 10)).toBe(5); // 2 requests per cycle
    expect(effectiveHz(4, false, 10)).toBe(2.5); // K-Line: 4 requests per cycle
    expect(effectiveHz(4, false, 1)).toBe(1);
  });
});
