import { describe, expect, it } from "vitest";
import { hexToBytes } from "../../src/bytes/index.js";
import {
  PID_DEFINITIONS,
  decodeDtc,
  decodeMode01Response,
  decodeMode02Response,
  decodePid,
  decodeSupportedPids,
  supportedPidsFromResponses,
} from "../../src/obd2/index.js";

/** Decodes `data` for `pid` and returns field values keyed by field key. */
function values(pid: number, data: string): Record<string, unknown> {
  const d = decodePid(pid, hexToBytes(data));
  return Object.fromEntries(d.fields.map((f) => [f.key, f.value]));
}

describe("PID table", () => {
  it("covers at least 60 PIDs with unique keys and mn/en names", () => {
    const defs = Object.values(PID_DEFINITIONS);
    expect(defs.length).toBeGreaterThanOrEqual(60);
    expect(new Set(defs.map((d) => d.key)).size).toBe(defs.length);
    for (const d of defs) {
      expect(d.name.en.length).toBeGreaterThan(0);
      expect(d.name.mn.length).toBeGreaterThan(0);
      expect(d.bytes).toBeGreaterThan(0);
    }
  });

  it("every numeric field of every PID stays within its declared range for all-00 and all-FF data", () => {
    for (const def of Object.values(PID_DEFINITIONS)) {
      for (const fill of [0x00, 0xff, 0x80]) {
        const decoded = decodePid(def.pid, new Uint8Array(def.bytes).fill(fill));
        for (const f of decoded.fields) {
          if (typeof f.value !== "number") continue;
          if (f.min !== undefined) expect(f.value, `${def.key}.${f.key}`).toBeGreaterThanOrEqual(f.min);
          if (f.max !== undefined) expect(f.value, `${def.key}.${f.key}`).toBeLessThanOrEqual(f.max);
        }
      }
    }
  });
});

describe("formulas (SAE J1979 Mode 01)", () => {
  it.each<[number, string, Record<string, unknown>]>([
    [0x01, "83 07 65 04", { mil: true, dtc_count: 3, ignition: "spark" }],
    [0x01, "00 0F 00 00", { mil: false, dtc_count: 0, ignition: "compression" }],
    [0x03, "02 00", { fuel_system_1: "closed_loop", fuel_system_2: "not_present" }],
    [0x03, "04 03", { fuel_system_1: "open_loop_load", fuel_system_2: "invalid" }],
    [0x04, "FF", { value: 100 }],
    [0x05, "7B", { value: 83 }],
    [0x05, "00", { value: -40 }],
    [0x06, "80", { value: 0 }],
    [0x06, "00", { value: -100 }],
    [0x0a, "64", { value: 300 }],
    [0x0b, "65", { value: 101 }],
    [0x0c, "1A F8", { value: 1726 }],
    [0x0d, "32", { value: 50 }],
    [0x0e, "80", { value: 0 }],
    [0x0e, "00", { value: -64 }],
    [0x0f, "3C", { value: 20 }],
    [0x10, "01 F4", { value: 5 }],
    [0x12, "04", { value: "outside_or_off" }],
    [0x13, "03", { value: 3 }],
    [0x14, "C8 80", { voltage: 1, trim: 0 }],
    [0x15, "C8 FF", { voltage: 1, trim: null }],
    [0x1c, "0B", { value: "jobd_obd2" }],
    [0x1c, "63", { value: "unknown_99" }],
    [0x1e, "01", { value: true }],
    [0x1f, "01 00", { value: 256 }],
    [0x21, "00 0A", { value: 10 }],
    [0x22, "00 64", { value: 7.9 }],
    [0x23, "00 0A", { value: 100 }],
    [0x24, "80 00 80 00", { lambda: 1, voltage: 4 }],
    [0x2f, "80", { value: 50.19607843137255 }],
    [0x30, "05", { value: 5 }],
    [0x31, "01 00", { value: 256 }],
    [0x32, "FF FC", { value: -1 }],
    [0x32, "00 08", { value: 2 }],
    [0x33, "65", { value: 101 }],
    [0x34, "80 00 80 00", { lambda: 1, current: 0 }],
    [0x34, "80 00 00 00", { lambda: 1, current: -128 }],
    [0x3c, "11 94", { value: 410 }],
    [0x42, "31 38", { value: 12.6 }],
    [0x43, "00 FF", { value: 100 }],
    [0x44, "80 00", { value: 1 }],
    [0x46, "28", { value: 0 }],
    [0x4d, "00 3C", { value: 60 }],
    [0x4e, "01 00", { value: 256 }],
    [0x4f, "01 02 03 04", { max_lambda: 1, max_o2_voltage: 2, max_o2_current: 3, max_map: 40 }],
    [0x50, "0A", { value: 100 }],
    [0x51, "01", { value: "gasoline" }],
    [0x51, "11", { value: "hybrid_gasoline" }],
    [0x51, "FE", { value: "unknown_254" }],
    [0x53, "00 C8", { value: 1 }],
    [0x54, "FF FF", { value: -1 }],
    [0x55, "80 00", { bank_a: 0, bank_b: -100 }],
    [0x59, "00 0A", { value: 100 }],
    [0x5b, "FF", { value: 100 }],
    [0x5c, "82", { value: 90 }],
    [0x5d, "69 00", { value: 0 }],
    [0x5e, "00 64", { value: 5 }],
    [0x61, "7D", { value: 0 }],
    [0x62, "FF", { value: 130 }],
    [0x63, "01 2C", { value: 300 }],
    [0xa6, "00 01 E2 40", { value: 12345.6 }],
  ])("PID %s <- %s", (pid, data, expected) => {
    const got = values(pid, data);
    for (const [k, v] of Object.entries(expected)) {
      if (typeof v === "number") expect(got[k], k).toBeCloseTo(v, 6);
      else expect(got[k], k).toEqual(v);
    }
  });

  it("returns units and localized names", () => {
    const d = decodePid(0x0c, hexToBytes("1AF8"));
    expect(d).toMatchObject({
      pid: 0x0c,
      key: "engine_rpm",
      name: { en: "Engine speed", mn: "Хөдөлгүүрийн эргэлт" },
    });
    expect(d.fields[0]).toMatchObject({ key: "value", unit: "rpm", min: 0, max: 16383.75 });
  });

  it("unknown PIDs and short data", () => {
    expect(decodePid(0xd5, hexToBytes("01 02"))).toMatchObject({
      key: "pid_d5",
      fields: [{ key: "raw", value: "0102", unit: "raw" }],
    });
    expect(() => decodePid(0x0c, hexToBytes("1A"))).toThrow(RangeError);
  });
});

describe("supported PIDs", () => {
  it("decodes a bitmap relative to its base", () => {
    expect(decodeSupportedPids(0x00, hexToBytes("BE 1F A8 13"))).toEqual([
      0x01, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x13, 0x15, 0x1c, 0x1f, 0x20,
    ]);
    expect(decodeSupportedPids(0x20, hexToBytes("80 00 00 01"))).toEqual([0x21, 0x40]);
  });

  it("merges several responses (and ECUs)", () => {
    const set = supportedPidsFromResponses([
      hexToBytes("41 00 08 18 00 01"),
      hexToBytes("41 00 80 00 00 00"),
      hexToBytes("41 20 00 00 00 00"),
      hexToBytes("49 02 01"), // ignored
    ]);
    expect([...set].sort((a, b) => a - b)).toEqual([0x01, 0x05, 0x0c, 0x0d, 0x20]);
  });

  it("rejects bad bases", () => {
    expect(() => decodeSupportedPids(0x10, hexToBytes("00000000"))).toThrow(RangeError);
    expect(() => decodeSupportedPids(0x00, hexToBytes("000000"))).toThrow(RangeError);
  });
});

describe("Mode 01 responses", () => {
  it("decodes a multi-PID response", () => {
    const r = decodeMode01Response(hexToBytes("41 0C 1A F8 0D 32 05 7B"));
    expect(r.map((d) => [d.key, d.fields[0]?.value])).toEqual([
      ["engine_rpm", 1726],
      ["vehicle_speed", 50],
      ["coolant_temp", 83],
    ]);
  });

  it("decodes supported-PID entries in a response", () => {
    const r = decodeMode01Response(hexToBytes("41 00 08 18 00 01"));
    expect(r[0]).toMatchObject({
      key: "supported_pids_01_20",
      fields: [{ value: [0x05, 0x0c, 0x0d, 0x20] }],
    });
  });

  it("stops at an unknown PID in a multi-PID response and returns the rest raw", () => {
    const r = decodeMode01Response(hexToBytes("41 0D 32 D5 01 02"));
    expect(r.map((d) => d.key)).toEqual(["vehicle_speed", "pid_d5"]);
    expect(r[1]?.fields[0]?.value).toBe("0102");
  });

  it("rejects non-Mode-01 payloads and truncation", () => {
    expect(() => decodeMode01Response(hexToBytes("42 0C 00 1A F8"))).toThrow(RangeError);
    expect(() => decodeMode01Response(hexToBytes("41 0C 1A"))).toThrow(RangeError);
    expect(() => decodeMode01Response(hexToBytes("41"))).toThrow(RangeError);
  });
});

describe("Mode 02 (freeze frame)", () => {
  it("decodes a PID with frame number", () => {
    const r = decodeMode02Response(hexToBytes("42 0C 00 1A F8"));
    expect(r).toMatchObject({ frame: 0, key: "engine_rpm", fields: [{ value: 1726 }] });
  });

  it("PID 02 is the DTC that stored the freeze frame", () => {
    expect(decodeMode02Response(hexToBytes("42 02 00 01 33"))).toMatchObject({
      frame: 0,
      key: "freeze_frame_dtc",
      fields: [{ key: "value", value: "P0133" }],
    });
    expect(decodeMode02Response(hexToBytes("42 02 01 00 00")).fields[0]?.value).toBeNull();
  });

  it("rejects bad payloads", () => {
    expect(() => decodeMode02Response(hexToBytes("41 0C 1A F8"))).toThrow(RangeError);
    expect(() => decodeMode02Response(hexToBytes("42 0C"))).toThrow(RangeError);
  });
});

describe("decodeDtc", () => {
  it.each([
    ["01 33", "P0133"],
    ["03 01", "P0301"],
    ["52 34", "C1234"],
    ["80 01", "B0001"],
    ["FF FF", "U3FFF"],
    ["00 00", null],
  ])("%s -> %s", (h, code) => {
    expect(decodeDtc(hexToBytes(h))).toBe(code);
  });
});
