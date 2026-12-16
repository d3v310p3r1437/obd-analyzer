import { base64urlEncode, utf8Encode } from "@obda/core";
import { describe, expect, it } from "vitest";
import {
  MAX_SHARE_CHARS,
  SHARE_PREFIX,
  buildSharePayload,
  decodeSharePayload,
  encodeSharePayload,
  vinTail,
  type ShareInput,
} from "../src/engineering/share-payload";

const VIN = "JTDKB20U793123456";

const input = (over: Partial<ShareInput> = {}): ShareInput => ({
  at: 1_700_000_000_000,
  vin: VIN,
  protocol: "ISO 15765-4 (CAN 11/500)",
  dtcs: [
    { code: "P0301", kind: "stored", ecu: "7E8" },
    { code: "P0420", kind: "pending", ecu: "7E8" },
    { code: "U0100", kind: "permanent", ecu: "7E9" },
  ],
  values: [
    { pid: 0x0c, field: "value", value: 750.123, unit: "rpm" },
    { pid: 0x05, field: "value", value: -40, unit: "°C" },
  ],
  ...over,
});

const raw = (obj: unknown) => SHARE_PREFIX + base64urlEncode(utf8Encode(JSON.stringify(obj)));

describe("vinTail", () => {
  it("keeps only the last 6 characters", () => {
    expect(vinTail(VIN)).toBe("123456");
    expect(vinTail(" jtdkb20u793123456 ")).toBe("123456");
    expect(vinTail("ZVW30-1234567")).toBe("234567");
    expect(vinTail(null)).toBeNull();
    expect(vinTail("")).toBeNull();
  });
});

describe("share payload", () => {
  it("round-trips a snapshot: masked VIN, protocol, codes and rounded values", () => {
    const text = encodeSharePayload(buildSharePayload(input()));
    expect(text.startsWith(SHARE_PREFIX)).toBe(true);
    expect(text).toMatch(/^obda1:[A-Za-z0-9_-]+$/);
    const r = decodeSharePayload(text);
    expect(r).toEqual({
      ok: true,
      payload: {
        ts: 1_700_000_000,
        vin6: "123456",
        proto: "ISO 15765-4 (CAN 11/500)",
        dtc: [
          ["P0301", "s", "7E8"],
          ["P0420", "p", "7E8"],
          ["U0100", "q", "7E9"],
        ],
        val: [
          [12, "value", 750.12, "rpm"],
          [5, "value", -40, "°C"],
        ],
      },
    });
  });

  it("never contains the full VIN, not even in the encoded text", () => {
    const text = encodeSharePayload(buildSharePayload(input()));
    const decoded = decodeSharePayload(text);
    expect(JSON.stringify(decoded)).not.toContain(VIN);
    expect(JSON.stringify(decoded)).not.toContain("JTDKB20U793");
    expect(text).not.toContain(base64urlEncode(utf8Encode(VIN)).slice(0, 12));
  });

  it("rejects a payload that carries more than 6 VIN characters", () => {
    const r = decodeSharePayload(raw({ ts: 1, vin6: VIN, dtc: [], val: [] }));
    expect(r).toEqual({ ok: false, error: "invalid" });
  });

  it("omits optional fields that are unknown", () => {
    const p = buildSharePayload(input({ vin: null, protocol: null, dtcs: [], values: [] }));
    expect(p).toEqual({ ts: 1_700_000_000, dtc: [], val: [] });
    expect(decodeSharePayload(encodeSharePayload(p))).toEqual({ ok: true, payload: p });
  });

  it("drops non-finite values, duplicate codes and malformed codes", () => {
    const p = buildSharePayload(
      input({
        dtcs: [
          { code: "P0301", kind: "stored", ecu: "7E8" },
          { code: "P0301", kind: "stored", ecu: "7E8" },
          { code: "not a code", kind: "stored", ecu: "7E8" },
        ],
        values: [{ pid: 0x0c, field: "value", value: Number.NaN, unit: "rpm" }],
      }),
    );
    expect(p.dtc).toEqual([["P0301", "s", "7E8"]]);
    expect(p.val).toEqual([]);
  });

  it("keeps the text under the size limit by dropping values first, then codes", () => {
    const many = input({
      dtcs: Array.from({ length: 40 }, (_, i) => ({
        code: `P0${(100 + i).toString(16).toUpperCase().padStart(3, "0")}`,
        kind: "stored" as const,
        ecu: "7E8",
      })),
      values: Array.from({ length: 12 }, (_, i) => ({
        pid: 0x10 + i,
        field: "value",
        value: 1234.56,
        unit: "km/h",
      })),
    });
    const payload = buildSharePayload(many);
    const small = encodeSharePayload(payload, 300);
    expect(small.length).toBeLessThanOrEqual(300);
    const r = decodeSharePayload(small);
    if (!r.ok) throw new Error("expected ok");
    expect(r.payload.cut).toBe(true);
    expect(r.payload.val).toEqual([]);
    expect(r.payload.dtc.length).toBeGreaterThan(0);
    expect(r.payload.dtc.length).toBeLessThan(40);
    expect(r.payload.vin6).toBe("123456");

    const full = encodeSharePayload(payload);
    expect(full.length).toBeLessThanOrEqual(MAX_SHARE_CHARS);
  });

  it("throws when even the bare snapshot does not fit", () => {
    expect(() => encodeSharePayload(buildSharePayload(input()), 20)).toThrow(RangeError);
  });

  it("rejects foreign, malformed and oversized input", () => {
    expect(decodeSharePayload("https://example.com")).toEqual({ ok: false, error: "not_obda" });
    expect(decodeSharePayload("obda2:abc")).toEqual({ ok: false, error: "unsupported_version" });
    expect(decodeSharePayload("obda1:***")).toEqual({ ok: false, error: "invalid" });
    expect(decodeSharePayload(SHARE_PREFIX + base64urlEncode(utf8Encode("{not json")))).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(decodeSharePayload(raw({ ts: "x", dtc: [], val: [] }))).toEqual({ ok: false, error: "invalid" });
    expect(decodeSharePayload(raw({ ts: 1, dtc: [["P0301", "x", "7E8"]], val: [] }))).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(decodeSharePayload(SHARE_PREFIX + "A".repeat(MAX_SHARE_CHARS * 2))).toEqual({
      ok: false,
      error: "too_large",
    });
  });
});
