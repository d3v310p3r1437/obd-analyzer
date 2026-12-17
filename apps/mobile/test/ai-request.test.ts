import { MAX_DTCS, MAX_SYMPTOMS_CHARS } from "@obda/diag-ai";
import { describe, expect, it } from "vitest";
import {
  LIVE_DATA_MAX_AGE_MS,
  MAX_PID_VALUES,
  buildDiagnosisRequest,
  pidValues,
  requestCodes,
  type DiagnosisInput,
  type VehicleInfo,
} from "../src/ai/request";
import { coolant, decoded, frame, rpm, sample } from "./ai-fixtures";

const NOW = 1_800_000_000_000;
const VIN = "JTDKB20U093123456";

function input(over: Partial<DiagnosisInput> = {}): DiagnosisInput {
  return {
    selectedCode: "P0301",
    readCodes: [],
    includeOtherCodes: true,
    freezeFrames: [],
    liveSamples: [],
    locale: "mn",
    now: NOW,
    ...over,
  };
}

function build(over: Partial<DiagnosisInput> = {}) {
  const r = buildDiagnosisRequest(input(over));
  if (!r.ok) throw new Error(`expected ok, got ${r.reason}`);
  return r.request;
}

describe("requestCodes", () => {
  const read = [
    { code: "P0171", kind: "pending" as const },
    { code: "P0301", kind: "stored" as const },
    { code: "P0171", kind: "stored" as const },
    { code: "U0100", kind: "permanent" as const },
    { code: "garbage", kind: "stored" as const },
  ];

  it("puts the selected code first, then the others once, stored over pending over permanent", () => {
    expect(requestCodes("p0301", read, true)).toEqual([
      { code: "P0301", status: "stored" },
      { code: "P0171", status: "stored" },
      { code: "U0100", status: "permanent" },
    ]);
  });

  it("sends only the selected code when the others are switched off", () => {
    expect(requestCodes("P0171", read, false)).toEqual([{ code: "P0171", status: "stored" }]);
  });

  it("works for a code that was not read (deep link): no status", () => {
    expect(requestCodes("P0420", [], true)).toEqual([{ code: "P0420" }]);
  });

  it("rejects a malformed selected code", () => {
    expect(requestCodes("X1234", read, true)).toBeNull();
    expect(buildDiagnosisRequest(input({ selectedCode: "../etc" }))).toEqual({
      ok: false,
      reason: "invalid_code",
    });
  });

  it("caps the list at MAX_DTCS", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      code: `P0${(100 + i).toString()}`,
      kind: "stored" as const,
    }));
    const codes = requestCodes("P0300", many, true);
    expect(codes).toHaveLength(MAX_DTCS);
    expect(codes?.[0]?.code).toBe("P0300");
  });
});

describe("buildDiagnosisRequest", () => {
  it("never carries the VIN, even when the vehicle object holds one", () => {
    const vehicle = {
      make: "Toyota",
      model: `Prius ${VIN}`,
      year: 2012,
      fuel: "hybrid",
      odometerKm: 123456.7,
      vin: VIN,
      name: VIN,
    } as VehicleInfo;
    const req = build({ vehicle, symptoms: `Миний машин ${VIN}, утас 9911 2233` });
    const json = JSON.stringify(req);
    expect(json).not.toContain(VIN);
    expect(json).not.toContain("123456");
    expect(json).not.toContain("99112233");
    expect(json).not.toContain("9911 2233");
    expect(req.vehicle).toEqual({
      make: "Toyota",
      model: "Prius [VIN]",
      year: 2012,
      fuel: "hybrid",
      odometer_km: 123457,
    });
    expect(req.symptoms).toBe("Миний машин [VIN], утас [number]");
  });

  it("leaves out the vehicle when it has no allowed facts", () => {
    expect(build({ vehicle: { vin: VIN } as VehicleInfo }).vehicle).toBeUndefined();
    expect(build({ vehicle: null }).vehicle).toBeUndefined();
  });

  it("limits symptoms to MAX_SYMPTOMS_CHARS and drops empty text", () => {
    expect(build({ symptoms: "а".repeat(MAX_SYMPTOMS_CHARS + 50) }).symptoms).toHaveLength(
      MAX_SYMPTOMS_CHARS,
    );
    expect(build({ symptoms: "   \u0000 " }).symptoms).toBeUndefined();
    expect(build({ symptoms: "  хүйтэн үед чичирнэ\u0007 " }).symptoms).toBe("хүйтэн үед чичирнэ");
  });

  it("uses freeze frames only of the codes it sends, numeric fields only", () => {
    const req = build({
      readCodes: [{ code: "P0171", kind: "stored" }],
      includeOtherCodes: false,
      freezeFrames: [
        frame("P0301", [
          rpm(820),
          decoded(0x03, "Fuel system status", [{ key: "s", value: "OL", unit: "" }]),
        ]),
        frame("P0171", [coolant(90)]),
        frame(null, [coolant(91)]),
      ],
    });
    expect(req.freeze_frame).toEqual([{ name: "Engine RPM мн", value: 820, unit: "rpm" }]);
  });

  it("names multi-field PIDs by field, in the request locale", () => {
    const o2 = decoded(0x14, "O2 sensor B1S1", [
      { key: "voltage", value: 0.45, unit: "V" },
      { key: "trim", value: -2.3, unit: "%" },
    ]);
    expect(pidValues([o2], "en")).toEqual([
      { name: "O2 sensor B1S1 (voltage)", value: 0.45, unit: "V" },
      { name: "O2 sensor B1S1 (trim)", value: -2.3, unit: "%" },
    ]);
  });

  it("sends only recent live data, the latest sample per ECU and PID", () => {
    const req = build({
      liveSamples: [
        sample(NOW - 5_000, rpm(900)),
        sample(NOW - 1_000, rpm(950)),
        sample(NOW - 1_000, rpm(700), "7E9"),
        sample(NOW - LIVE_DATA_MAX_AGE_MS - 1, coolant(40)),
        sample(NOW + 60_000, coolant(200)),
      ],
    });
    expect(req.live_data).toEqual([
      { name: "Engine RPM мн", value: 950, unit: "rpm" },
      { name: "Engine RPM мн", value: 700, unit: "rpm" },
    ]);
  });

  it("caps value lists at the schema limit and skips non-finite values", () => {
    const pids = Array.from({ length: 80 }, (_, i) => rpm(i));
    expect(pidValues(pids, "mn")).toHaveLength(MAX_PID_VALUES);
    expect(pidValues([rpm(Number.NaN), rpm(Number.POSITIVE_INFINITY)], "mn")).toEqual([]);
  });

  it("produces a request that passes the shared schema, with defaults applied", () => {
    const req = build({ locale: "en" });
    expect(req).toEqual({ dtcs: [{ code: "P0301" }], locale: "en" });
  });
});
