import { describe, expect, it } from "vitest";
import { DECODE_TYPES, canIdBits, vehicleProfileSchema } from "../src/index.js";
import { TRACE, ecu, lockAction, profile, signal } from "./fixtures.js";

const ok = (p: unknown) => vehicleProfileSchema.safeParse(p).success;

describe("vehicleProfileSchema", () => {
  it("accepts the fixture profile", () => {
    expect(ok(profile())).toBe(true);
  });

  it("fills defaults for signals, actions and features", () => {
    const { signals: _s, actions: _a, features: _f, ...minimal } = profile();
    const parsed = vehicleProfileSchema.parse(minimal);
    expect(parsed.signals).toEqual([]);
    expect(parsed.actions).toEqual({});
    expect(parsed.features).toEqual({});
  });

  it("accepts 11-bit and 29-bit CAN ids", () => {
    expect(ok(profile({ ecus: [ecu({ tx: 0x7ff, rx: 0 })] }))).toBe(true);
    expect(ok(profile({ ecus: [ecu({ tx: 0x18da10f1, rx: 0x18daf110 })] }))).toBe(true);
    expect(ok(profile({ ecus: [ecu({ tx: 0x1fffffff, rx: 0x18daf110 })] }))).toBe(true);
    expect(canIdBits(0x7ff)).toBe(11);
    expect(canIdBits(0x800)).toBe(29);
  });

  const invalid: [string, Record<string, unknown>][] = [
    ["tx above 29 bits", { ecus: [ecu({ tx: 0x20000000 })] }],
    ["negative rx", { ecus: [ecu({ rx: -1 })] }],
    ["fractional tx", { ecus: [ecu({ tx: 0x7e0 + 0.5 })] }],
    ["unknown ECU protocol", { ecus: [{ ...ecu(), protocol: "CAN_RAW" }] }],
    ["no ECUs", { ecus: [] }],
    ["odd-length request", { signals: [signal({ request: "218" })] }],
    ["non-hex request", { signals: [signal({ request: "21GG" })] }],
    ["request with spaces", { signals: [signal({ request: "21 81" })] }],
    ["empty request", { signals: [signal({ request: "" })] }],
    ["unknown decode type", { signals: [{ ...signal(), decode: { type: "u64", offset: 0 } }] }],
    [
      "unsafe formula (call)",
      { signals: [signal({ decode: { type: "formula", offset: 0, expr: "Math.max(A,B)" } })] },
    ],
    [
      "unsafe formula (code)",
      { signals: [signal({ decode: { type: "formula", offset: 0, expr: "A;process.exit()" } })] },
    ],
    [
      "unknown formula variable",
      { signals: [signal({ decode: { type: "formula", offset: 0, expr: "E*2" } })] },
    ],
    [
      "bits outside the byte",
      { signals: [signal({ decode: { type: "bits", offset: 0, bit: 6, length: 4 } })] },
    ],
    ["array count 0", { signals: [signal({ decode: { type: "array_u16be", offset: 0, count: 0 } })] }],
    ["verified ECU without evidence", { ecus: [ecu({ verified: true, evidence: [] })] }],
    ["verified signal without evidence", { signals: [signal({ verified: true, evidence: [] })] }],
    ["bad trace id", { ecus: [ecu({ evidence: ["../etc/passwd"] })] }],
    ["verified action without steps", { actions: { LOCK: lockAction({ steps: [] }) } }],
    [
      "verified action with an unverified step",
      {
        actions: {
          LOCK: lockAction({ steps: [{ ecu: "body", request: "2F900003", verified: false, evidence: [] }] }),
        },
      },
    ],
    [
      "verified step without evidence",
      {
        actions: {
          LOCK: lockAction({ steps: [{ ecu: "body", request: "2F900003", verified: true, evidence: [] }] }),
        },
      },
    ],
    [
      "verified action with an unverified wake frame",
      {
        actions: {
          LOCK: lockAction({
            wake: { method: "can_frame", id: 0x750, data: "01", verified: false, evidence: [] },
          }),
        },
      },
    ],
    [
      "wake frame longer than 8 bytes",
      {
        actions: {
          LOCK: lockAction({
            wake: {
              method: "can_frame",
              id: 0x750,
              data: "010203040506070809",
              verified: true,
              evidence: [TRACE],
            },
          }),
        },
      },
    ],
    ["unknown precondition", { actions: { LOCK: { ...lockAction(), preconditions: ["sunny"] } } }],
    ["bad id", { id: "Toyota_Prius" }],
    ["years reversed", { years: [2015, 2009] }],
    ["WMI with I/O/Q", { match: { vin_wmi: ["JTI"], calid_prefix: [] } }],
    ["WMI too long", { match: { vin_wmi: ["JTDK"], calid_prefix: [] } }],
    ["CALID prefix too long", { match: { vin_wmi: [], calid_prefix: ["12345678901234567"] } }],
    ["unknown bus protocol", { bus: { obd_protocol: "CAN", can_fd: false, secure_gateway: false } }],
    ["unknown top-level field", { extra: 1 }],
    ["unknown ECU field", { ecus: [{ ...ecu(), note: "x" }] }],
  ];
  it.each(invalid)("rejects %s", (_name, override) => {
    expect(ok({ ...profile(), ...override })).toBe(false);
  });

  it("accepts a verified action with verified steps and wake frame", () => {
    const wake = { method: "can_frame" as const, id: 0x750, data: "0102", verified: true, evidence: [TRACE] };
    expect(ok(profile({ actions: { LOCK: lockAction({ wake }) } }))).toBe(true);
  });

  it("accepts an unverified action with no steps (draft)", () => {
    expect(ok(profile({ actions: { LOCK: lockAction({ verified: false, steps: [] }) } }))).toBe(true);
  });

  it("accepts every supported decode type", () => {
    const decodes = [
      { type: "u8", offset: 3 },
      { type: "u16be", offset: 3, scale: 0.1, bias: -40, unit: "kPa" },
      { type: "s16be", offset: 3 },
      { type: "u32be", offset: 3 },
      { type: "bits", offset: 3, bit: 4, length: 4 },
      { type: "array_u16be", offset: 2, count: 14, scale: 0.01, unit: "V" },
      { type: "formula", offset: 3, expr: "(A*256+B)/4" },
    ] as const;
    expect(decodes.map((d) => d.type)).toEqual([...DECODE_TYPES]);
    for (const decode of decodes) expect(ok(profile({ signals: [signal({ decode })] }))).toBe(true);
  });
});
