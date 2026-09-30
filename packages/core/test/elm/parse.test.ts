import { describe, expect, it } from "vitest";
import { bytesToHex } from "../../src/bytes/index.js";
import {
  ElmError,
  assembleResponses,
  classifyResponse,
  cleanLines,
  getProtocol,
  parseHeaderLine,
} from "../../src/elm/index.js";

const hex = (b: Uint8Array) => bytesToHex(b, { upper: true, separator: " " });
const can11 = getProtocol(6)!;
const can29 = getProtocol(7)!;
const iso9141 = getProtocol(3)!;

describe("cleanLines", () => {
  it("drops echo, prompt, blank lines, NUL bytes and progress messages", () => {
    const raw = "010C\r\0SEARCHING...\r7E8 04 41 0C 1A F8\r\r>";
    expect(cleanLines(raw, "010C")).toEqual(["7E8 04 41 0C 1A F8"]);
    expect(cleanLines("BUS INIT: ...OK\r41 0C 1A F8\r\r>", "010C")).toEqual(["41 0C 1A F8"]);
    expect(cleanLines("\r\n OK \r\n\r\n>", "ATE0")).toEqual(["OK"]);
  });

  it("keeps echo-like lines that are not the echo", () => {
    expect(cleanLines("ATI\rELM327 v1.5\r\r>", "ATI")).toEqual(["ELM327 v1.5"]);
  });
});

describe("classifyResponse", () => {
  it("NO DATA -> empty data", () => {
    expect(classifyResponse(["NO DATA"])).toEqual({ kind: "no-data" });
  });

  it.each([
    ["?", "UNKNOWN_COMMAND"],
    ["UNABLE TO CONNECT", "UNABLE_TO_CONNECT"],
    ["CAN ERROR", "CAN_ERROR"],
    ["BUS INIT: ...ERROR", "BUS_INIT_ERROR"],
    ["BUS BUSY", "BUS_BUSY"],
    ["BUS ERROR", "BUS_ERROR"],
    ["DATA ERROR", "DATA_ERROR"],
    ["<DATA ERROR", "DATA_ERROR"],
    ["BUFFER FULL", "BUFFER_FULL"],
    ["FB ERROR", "FB_ERROR"],
    ["LV RESET", "LV_RESET"],
    ["STOPPED", "STOPPED"],
    ["ERR94", "INTERNAL_ERROR"],
    ["ACT ALERT", "ACT_ALERT"],
  ])("%s -> %s", (line, code) => {
    expect(classifyResponse(["7E8 04 41 0C 1A F8", line])).toEqual({ kind: "error", code, message: line });
  });

  it("data lines pass through", () => {
    expect(classifyResponse(["7E8 04 41 0C 1A F8"])).toEqual({ kind: "data", lines: ["7E8 04 41 0C 1A F8"] });
  });
});

describe("parseHeaderLine", () => {
  it("parses 11-bit CAN with and without spaces", () => {
    expect(parseHeaderLine("7E8 04 41 0C 1A F8", can11)).toEqual({
      header: "7E8",
      data: expect.any(Uint8Array),
    });
    const a = parseHeaderLine("7E8 04 41 0C 1A F8", can11);
    const b = parseHeaderLine("7E804410C1AF8", can11);
    expect(a.header).toBe("7E8");
    expect(hex(a.data)).toBe("04 41 0C 1A F8");
    expect(b).toEqual(a);
  });

  it("parses 29-bit CAN", () => {
    const a = parseHeaderLine("18 DA F1 10 04 41 0C 1A F8", can29);
    const b = parseHeaderLine("18DAF110 04410C1AF8", can29);
    expect(a.header).toBe("18DAF110");
    expect(hex(a.data)).toBe("04 41 0C 1A F8");
    expect(b).toEqual(a);
  });

  it("parses non-CAN headers: source address, checksum removed", () => {
    const r = parseHeaderLine("48 6B 10 41 0C 1A F8 C2", iso9141);
    expect(r.header).toBe("10");
    expect(hex(r.data)).toBe("41 0C 1A F8");
  });

  it.each(["7E8", "7E8 0", "ZZZ 04 41", "7E8 04 41 0C 1A F8 00 00 00 00"])("rejects %j", (line) => {
    expect(() => parseHeaderLine(line, can11)).toThrow(ElmError);
  });

  it("rejects too-short non-CAN lines", () => {
    expect(() => parseHeaderLine("48 6B 10", iso9141)).toThrow(ElmError);
  });
});

describe("assembleResponses (CAN / ISO-TP)", () => {
  it("single frames from several ECUs, ignoring padding", () => {
    const r = assembleResponses(["7E8 04 41 0C 1A F8 AA AA AA", "7E9 04 41 0C 1A F0"], can11);
    expect(r.map((x) => [x.ecu, hex(x.payload)])).toEqual([
      ["7E8", "41 0C 1A F8"],
      ["7E9", "41 0C 1A F0"],
    ]);
  });

  it("multi-frame VIN", () => {
    const r = assembleResponses(
      ["7E8 10 14 49 02 01 31 44 34", "7E8 21 47 50 30 30 52 35 35", "7E8 22 42 31 32 33 34 35 36"],
      can11,
    );
    expect(r).toHaveLength(1);
    expect(hex(r[0]!.payload)).toBe("49 02 01 31 44 34 47 50 30 30 52 35 35 42 31 32 33 34 35 36");
  });

  it("interleaved multi-frame responses from two ECUs", () => {
    const r = assembleResponses(
      [
        "7E8 10 08 43 03 01 01 02 02",
        "7E9 10 08 43 03 03 03 04 04",
        "7E9 21 05 05 00 00 00 00 00",
        "7E8 21 06 06 00 00 00 00 00",
      ],
      can11,
    );
    expect(r.map((x) => [x.ecu, hex(x.payload)])).toEqual([
      ["7E9", "43 03 03 03 04 04 05 05"],
      ["7E8", "43 03 01 01 02 02 06 06"],
    ]);
  });

  it("sequence numbers wrap from F to 0", () => {
    const len = 6 + 7 * 17;
    const lines = ["7E8 10 " + len.toString(16).toUpperCase().padStart(2, "0") + " 00 00 00 00 00 00"];
    for (let i = 1; i <= 17; i++)
      lines.push(`7E8 2${(i % 16).toString(16).toUpperCase()} 00 00 00 00 00 00 00`);
    const r = assembleResponses(lines, can11);
    expect(r[0]!.payload.length).toBe(len);
  });

  it("29-bit", () => {
    const r = assembleResponses(["18 DA F1 10 03 41 0D 2A"], can29);
    expect(r[0]!.ecu).toBe("18DAF110");
  });

  it("errors on out-of-sequence CF", () => {
    expect(() =>
      assembleResponses(["7E8 10 14 49 02 01 31 44 34", "7E8 23 47 50 30 30 52 35 35"], can11),
    ).toThrow(ElmError);
  });

  it("errors on CF without FF", () => {
    expect(() => assembleResponses(["7E8 21 47 50 30 30 52 35 35"], can11)).toThrow(ElmError);
  });

  it("errors on incomplete multi-frame", () => {
    expect(() => assembleResponses(["7E8 10 14 49 02 01 31 44 34"], can11)).toThrow(ElmError);
  });

  it("errors on flow-control or invalid PCI in a response", () => {
    expect(() => assembleResponses(["7E8 30 00 00"], can11)).toThrow(ElmError);
    expect(() => assembleResponses(["7E8 00 41"], can11)).toThrow(ElmError);
    expect(() => assembleResponses(["7E8 05 41 0C"], can11)).toThrow(ElmError);
  });

  it("non-CAN: one message per line", () => {
    const r = assembleResponses(["48 6B 10 41 0C 1A F8 C2", "48 6B 18 41 0C 1A F0 C0"], iso9141);
    expect(r.map((x) => [x.ecu, hex(x.payload)])).toEqual([
      ["10", "41 0C 1A F8"],
      ["18", "41 0C 1A F0"],
    ]);
  });
});

describe("getProtocol", () => {
  it("knows protocols 1..C", () => {
    expect(getProtocol(6)).toMatchObject({
      id: 6,
      can: true,
      idBits: 11,
      name: "ISO 15765-4 CAN (11 bit ID, 500 kbaud)",
    });
    expect(getProtocol(0xa)).toMatchObject({ can: true, idBits: 29 });
    expect(getProtocol(3)).toMatchObject({ can: false });
    expect(getProtocol(0)).toBeUndefined();
    expect(getProtocol(13)).toBeUndefined();
  });
});
