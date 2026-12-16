import { describe, expect, it } from "vitest";
import {
  DiagnosticSession,
  HYBRID_DEMO_READINGS,
  TransportAbortError,
  runPrePurchaseCheck,
  utf8Encode,
  type OdometerReader,
  type PrePurchaseStep,
} from "../../src/index.js";
import { FakeRequester, busError, type Script } from "../session/fake-requester.js";

const hexOf = (s: string) => Array.from(utf8Encode(s), (b) => b.toString(16).padStart(2, "0")).join("");
const VIN = "JTDKB20U793123456";

// Supported: 01, 21, 31, A6 (chain 00 -> 20 -> 40 -> 60 -> 80 -> A0). Both ECUs answer PID A6.
const CAR: Script = {
  "0100": ["7E8:410080000001", "7E9:410080000001"],
  "0120": ["7E8:412080008001"],
  "0140": ["7E8:414000000001"],
  "0160": ["7E8:416000000001"],
  "0180": ["7E8:418000000001"],
  "01A0": ["7E8:41A004000000", "7E9:41A004000000"],
  "0101": ["7E8:410100076500"], // MIL off, all monitors complete
  "0121": ["7E8:41210000"],
  "0131": ["7E8:41311388"], // 5000 km since clear
  "0902": [`7E8:490201${hexOf(VIN)}`],
  "03": ["7E8:4300", "7E9:4300"],
  "07": ["7E8:4700", "7E9:4700"],
  "0A": ["7E8:4A00", "7E9:4A00"],
  "01A6": ["7E8:41A60012D687", "7E9:41A60012D6EB"], // 123 456.7 km and 123 466.7 km
  "0600": ["7E8:4600C0000000"],
  "0601": ["7E8:4601010B01C200000384"],
  "0602": ["7E8:4602070B005000000064"],
};

const session = (script: Script = CAR) => {
  const r = new FakeRequester(script);
  return { r, s: new DiagnosticSession(r, { minIntervalMs: 0 }) };
};

describe("runPrePurchaseCheck", () => {
  it("reads everything read-only and scores a clean vehicle", async () => {
    const { r, s } = session();
    const steps: PrePurchaseStep[] = [];
    const res = await runPrePurchaseCheck(s, { onProgress: (st) => steps.push(st) });

    expect(steps).toEqual(["scan", "odometer", "monitor_tests", "assess"]);
    expect(res.errors).toEqual([]);
    expect(res.scan.vin).toEqual([{ ecu: "7E8", value: { vin: VIN, valid17: true } }]);
    expect(res.odometers).toEqual([
      { source: "obd_pid_a6", ecu: "7E8", km: 123456.7, verified: true },
      { source: "obd_pid_a6", ecu: "7E9", km: 123466.7, verified: true },
    ]);
    expect(res.monitorTests?.ecus[0]?.tests).toHaveLength(2);
    expect(res.assessment.findings).toEqual([]);
    expect(res.assessment.odometer.status).toBe("consistent");
    expect(res.assessment.score).toBe(100);
    expect(res.assessment.band).toBe("good");
    expect(res.assessment.notChecked).toEqual(["hybrid_battery"]);

    const services = new Set(r.requests.map((q) => q.slice(0, 2)));
    expect([...services].sort()).toEqual(["01", "03", "06", "07", "09", "0A"]);
    expect(r.requests).toContain("01A6");
  });

  it("finds an odometer mismatch between modules", async () => {
    const { s } = session({ ...CAR, "01A6": ["7E8:41A60012D687", "7E9:41A6001F0B87"] });
    const res = await runPrePurchaseCheck(s);
    expect(res.assessment.findings.map((f) => [f.id, f.severity])).toEqual([
      ["odometer_mismatch", "critical"],
    ]);
    expect(res.assessment.findings[0]!.evidence).toMatchObject({ minKm: 123456.7, maxKm: 203456.7 });
    expect(res.assessment.score).toBe(50);
    expect(res.assessment.band).toBe("poor");
  });

  it("adds profile odometer readers, skips null answers and records failing readers", async () => {
    const { s } = session({ ...CAR, "01A6": ["7E8:41A60012D687"] });
    const readers: OdometerReader[] = [
      { source: "profile:odometer_cluster", ecu: "7C0", verified: false, read: async () => 123_400 },
      { source: "profile:odometer_abs", ecu: "7B0", verified: false, read: async () => null },
      {
        source: "profile:odometer_bcm",
        ecu: "750",
        verified: false,
        read: async () => Promise.reject(new Error("NRC 0x31")),
      },
    ];
    const res = await runPrePurchaseCheck(s, { odometerReaders: readers });
    expect(res.odometers.map((o) => `${o.ecu}/${o.source}`)).toEqual([
      "7C0/profile:odometer_cluster",
      "7E8/obd_pid_a6",
    ]);
    expect(res.errors).toEqual([
      { step: "odometer_profile:odometer_bcm", code: "Error", message: "NRC 0x31" },
    ]);
    expect(res.assessment.odometer).toMatchObject({ status: "consistent", usesUnverified: true });
    expect(res.assessment.checks.find((c) => c.area === "odometer")).toMatchObject({
      status: "ok",
      partial: true,
    });
  });

  it("does not ask for PID A6 when it is not supported", async () => {
    const { r, s } = session({ ...CAR, "01A0": ["7E8:41A000000000"] });
    const res = await runPrePurchaseCheck(s);
    expect(r.requests).not.toContain("01A6");
    expect(res.odometers).toEqual([]);
    expect(res.assessment.checks.find((c) => c.area === "odometer")?.reason).toBe("no_data");
  });

  it("can skip Mode 06", async () => {
    const { r, s } = session();
    const steps: PrePurchaseStep[] = [];
    const res = await runPrePurchaseCheck(s, { readMonitorTests: false, onProgress: (st) => steps.push(st) });
    expect(r.requests.some((q) => q.startsWith("06"))).toBe(false);
    expect(steps).toEqual(["scan", "odometer", "assess"]);
    expect(res.monitorTests).toBeNull();
    expect(res.assessment.notChecked).toEqual(["monitor_tests", "hybrid_battery"]);
  });

  it("records failing steps and treats their data as not checked", async () => {
    const { s } = session({ ...CAR, "07": busError(), "01A6": busError(), "0600": busError() });
    const res = await runPrePurchaseCheck(s);
    expect(res.errors.map((e) => e.step)).toEqual(["dtcs_pending", "odometer_pid_a6", "mode06_00"]);
    const check = (area: string) => res.assessment.checks.find((c) => c.area === area);
    expect(check("dtcs")).toMatchObject({ status: "ok", partial: true });
    expect(check("odometer")?.status).toBe("not_checked");
    expect(check("monitor_tests")).toMatchObject({ status: "not_checked", reason: "no_data" });
  });

  it("an unanswered vehicle gives insufficient data, not a good score", async () => {
    const { s } = session({});
    const res = await runPrePurchaseCheck(s);
    expect(res.assessment.band).toBe("insufficient_data");
    expect(res.assessment.confidence).toBe("low");
  });

  it("passes the hybrid battery input through", async () => {
    const { s } = session();
    const res = await runPrePurchaseCheck(s, { hybridBattery: "not_applicable" });
    expect(res.assessment.notChecked).toEqual([]);
    expect(res.assessment.coverage).toBe(1);
  });

  it("reads and analyzes the hybrid battery through the reader", async () => {
    const { s } = session();
    const steps: PrePurchaseStep[] = [];
    const res = await runPrePurchaseCheck(s, {
      onProgress: (st) => steps.push(st),
      hybridBatteryReader: { read: () => Promise.resolve(HYBRID_DEMO_READINGS.one_weak_block) },
    });
    expect(steps).toEqual(["scan", "odometer", "monitor_tests", "hybrid_battery", "assess"]);
    expect(res.hybridBattery?.blocks.find((b) => b.index === 7)?.status).toBe("weak");
    const check = res.assessment.checks.find((c) => c.area === "hybrid_battery");
    // Demo data is unverified: checked, but counts as partial.
    expect(check).toMatchObject({ status: "issue", partial: true });
    expect(res.assessment.findings.map((f) => f.id)).toContain("hybrid_battery_weak");
  });

  it("an unanswered or failing hybrid reader leaves the area not checked", async () => {
    const quiet = await runPrePurchaseCheck(session().s, {
      hybridBatteryReader: { read: () => Promise.resolve(null) },
    });
    expect(quiet.hybridBattery).toBeNull();
    expect(quiet.assessment.notChecked).toEqual(["hybrid_battery"]);

    const failing = await runPrePurchaseCheck(session().s, {
      hybridBatteryReader: { read: () => Promise.reject(new Error("NO DATA")) },
    });
    expect(failing.errors.map((e) => e.step)).toEqual(["hybrid_battery"]);
    expect(failing.assessment.notChecked).toEqual(["hybrid_battery"]);

    const empty = await runPrePurchaseCheck(session().s, {
      hybridBatteryReader: {
        read: () => Promise.resolve({ blockVoltages: [15.6], verified: true, source: "test" }),
      },
    });
    expect(empty.hybridBattery?.band).toBe("insufficient_data");
    expect(empty.assessment.checks.find((c) => c.area === "hybrid_battery")?.reason).toBe("no_data");
  });

  it("a direct hybrid input wins over the reader", async () => {
    let called = false;
    const res = await runPrePurchaseCheck(session().s, {
      hybridBattery: "not_applicable",
      hybridBatteryReader: {
        read: () => {
          called = true;
          return Promise.resolve(null);
        },
      },
    });
    expect(called).toBe(false);
    expect(res.assessment.notChecked).toEqual([]);
  });

  it("stops on abort", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(runPrePurchaseCheck(session().s, { signal: ac.signal })).rejects.toBeInstanceOf(
      TransportAbortError,
    );

    const ac2 = new AbortController();
    const { r, s } = session();
    const reader: OdometerReader = {
      source: "profile:odo",
      ecu: "7C0",
      verified: false,
      read: async () => {
        ac2.abort();
        throw new TransportAbortError();
      },
    };
    await expect(runPrePurchaseCheck(s, { signal: ac2.signal, odometerReaders: [reader] })).rejects.toThrow(
      "operation aborted",
    );
    expect(r.requests.some((q) => q.startsWith("06"))).toBe(false);
  });
});

describe("DiagnosticSession.readPidPerEcu", () => {
  it("returns every ECU's decoded answer and skips truncated ones", async () => {
    const { r, s } = session({ "01A6": ["7E9:41A6001F0B87", "7E8:41A60012D687", "7EA:41A600"] });
    const res = await s.readPidPerEcu(0xa6);
    expect(r.requests).toEqual(["01A6"]);
    expect(res.map((x) => [x.ecu, x.pid.fields[0]?.value])).toEqual([
      ["7E8", 123456.7],
      ["7E9", 203456.7],
    ]);
  });

  it("rejects invalid PIDs", async () => {
    const { s } = session();
    await expect(s.readPidPerEcu(0x20)).rejects.toThrow(RangeError);
    await expect(s.readPidPerEcu(0x100)).rejects.toThrow(RangeError);
  });
});
