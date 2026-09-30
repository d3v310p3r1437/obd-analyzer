import { describe, expect, it } from "vitest";
import { bytesToHex } from "../../src/bytes/index.js";
import {
  FlowStatus,
  IsoTpError,
  decodePci,
  encodeFlowControl,
  msToStMin,
  segment,
  stMinToMs,
} from "../../src/isotp/index.js";

const hex = (b: Uint8Array) => bytesToHex(b, { upper: true, separator: " " });
const seq = (n: number) => Uint8Array.from({ length: n }, (_, i) => i & 0xff);

describe("segment", () => {
  it("single frame without and with padding", () => {
    expect(segment(Uint8Array.of(0x01, 0x0c)).map(hex)).toEqual(["02 01 0C"]);
    expect(segment(Uint8Array.of(0x01, 0x0c), { padding: 0xaa }).map(hex)).toEqual([
      "02 01 0C AA AA AA AA AA",
    ]);
    expect(segment(seq(7)).map(hex)).toEqual(["07 00 01 02 03 04 05 06"]);
  });

  it("first + consecutive frames", () => {
    const frames = segment(seq(20), { padding: 0x55 });
    expect(frames.map(hex)).toEqual([
      "10 14 00 01 02 03 04 05",
      "21 06 07 08 09 0A 0B 0C",
      "22 0D 0E 0F 10 11 12 13",
    ]);
    expect(segment(seq(8), { padding: 0x55 }).map(hex)).toEqual([
      "10 08 00 01 02 03 04 05",
      "21 06 07 55 55 55 55 55",
    ]);
  });

  it("maximum classic length is 4095", () => {
    const frames = segment(seq(4095));
    expect(hex(frames[0]!.slice(0, 2))).toBe("1F FF");
    expect(frames).toHaveLength(1 + Math.ceil((4095 - 6) / 7));
    expect(() => segment(seq(4096))).toThrow(IsoTpError);
    expect(() => segment(new Uint8Array(0))).toThrow(IsoTpError);
  });
});

describe("flow control + STmin", () => {
  it("encodes FC frames", () => {
    expect(hex(encodeFlowControl({ status: FlowStatus.ContinueToSend, blockSize: 0, stMin: 0 }))).toBe(
      "30 00 00",
    );
    expect(hex(encodeFlowControl({ status: FlowStatus.Wait, blockSize: 8, stMin: 0x14 }, 0xaa))).toBe(
      "31 08 14 AA AA AA AA AA",
    );
    expect(decodePci(encodeFlowControl({ status: FlowStatus.Overflow, blockSize: 1, stMin: 0xf1 }))).toEqual({
      type: "flow-control",
      status: 2,
      blockSize: 1,
      stMin: 0xf1,
    });
  });

  it("STmin conversion", () => {
    expect(stMinToMs(0)).toBe(0);
    expect(stMinToMs(0x7f)).toBe(127);
    expect(stMinToMs(0xf1)).toBeCloseTo(0.1);
    expect(stMinToMs(0xf9)).toBeCloseTo(0.9);
    expect(stMinToMs(0x80)).toBe(127); // reserved -> max
    expect(stMinToMs(0xfa)).toBe(127);
    expect(msToStMin(0)).toBe(0);
    expect(msToStMin(20)).toBe(0x14);
    expect(msToStMin(0.3)).toBe(0xf3);
    expect(msToStMin(500)).toBe(0x7f);
  });
});

describe("decodePci", () => {
  it.each([
    ["", undefined],
    ["00", undefined],
    ["08 00 00 00 00 00 00 00 00", undefined],
    ["03 41 0D", undefined],
    ["10 07 00 00 00 00 00 00", undefined],
    ["10", undefined],
    ["30 00", undefined],
    ["40 00", undefined],
  ])("rejects %j", (h, expected) => {
    const bytes = Uint8Array.from((h.replace(/ /g, "").match(/../g) ?? []).map((x) => parseInt(x, 16)));
    expect(decodePci(bytes)).toBe(expected);
  });
});
