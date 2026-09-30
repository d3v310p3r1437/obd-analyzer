import { describe, expect, it } from "vitest";
import { bytesToHex } from "../../src/bytes/index.js";
import { TraceRequester, parseTrace } from "../../src/trace/index.js";

const TRACE = `
# obdsim trace v1
# meta: protocol=5
> 01 0C
< 10 41 0C 0B B8
> 01 0C
< 10 41 0C 0C 1C
> 03
< 10 43 01 01 01 02 01 03
< 10 43 01 04 00 00 00 00
> 01 42
`;

describe("parseTrace", () => {
  it("parses requests, responses and protocol meta", () => {
    const t = parseTrace(TRACE);
    expect(t.protocol?.id).toBe(5);
    expect(t.exchanges).toHaveLength(4);
    expect(t.exchanges[2]!.responses.map((r) => [r.ecu, bytesToHex(r.payload)])).toEqual([
      ["10", "43010101020103"],
      ["10", "43010400000000"],
    ]);
    expect(t.exchanges[3]!.responses).toEqual([]);
  });

  it("defaults to CAN 11/500", () => {
    expect(parseTrace("> 0100\n< 7E8 4100 80000000").protocol?.id).toBe(6);
  });

  it.each([
    ["< 7E8 41 0C", "response before any request"],
    ["> 0G", "invalid hex"],
    ["> 01 0C\n< XYZ 41", "invalid ECU header"],
    ["> 01 0C\n< 7E8", "empty payload"],
    ["? 01", "expected"],
  ])("rejects %j", (text, msg) => {
    expect(() => parseTrace(text)).toThrow(msg);
  });
});

describe("TraceRequester", () => {
  it("replays in order, wraps around and returns [] for unknown requests", async () => {
    const r = new TraceRequester(parseTrace(TRACE));
    const rpm = async () => bytesToHex((await r.request("010C"))[0]!.payload);
    expect(await rpm()).toBe("410c0bb8");
    expect(await rpm()).toBe("410c0c1c");
    expect(await rpm()).toBe("410c0bb8");
    expect(await r.request(Uint8Array.of(0x01, 0x05))).toEqual([]);
    expect(await r.request("0142")).toEqual([]);
    expect(r.protocol?.can).toBe(false);
  });
});
