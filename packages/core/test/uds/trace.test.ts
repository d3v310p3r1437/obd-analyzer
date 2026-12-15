// Trace tests for the UDS client (P2-01). The trace is SYNTHETIC; once real recordings exist (P0-08),
// add them next to it with the expected values.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TraceUdsLink,
  UdsClient,
  UdsNegativeResponseError,
  bytesToHex,
  hexToBytes,
  parseTrace,
  utf8Decode,
} from "../../src/index.js";

const trace = parseTrace(
  readFileSync(fileURLToPath(new URL("./traces/synthetic-engine-ecu.trace", import.meta.url)), "utf8"),
);

function engine() {
  const link = new TraceUdsLink(trace, "7E8");
  return { link, client: new UdsClient(link, { minIntervalMs: 0, busyRetryDelayMs: 0 }) };
}

describe("UDS trace replay (synthetic engine ECU)", () => {
  it("reads DTCs through a response-pending answer", async () => {
    const { client } = engine();
    const r = await client.readDtcsByStatusMask();
    expect(
      r.dtcs.map((d) => ({ code: d.code, confirmed: d.status.confirmed, pending: d.status.pending })),
    ).toEqual([
      { code: "P0133-1C", confirmed: true, pending: true },
      { code: "U0100-87", confirmed: true, pending: false },
    ]);
    expect((await client.reportNumberOfDtcByStatusMask()).count).toBe(2);
  });

  it("reads the VIN DID", async () => {
    const { client } = engine();
    expect(utf8Decode(await client.readDataByIdentifier(0xf190))).toBe("1D4GP00R55B123456");
  });

  it("reports an unsupported DID as requestOutOfRange", async () => {
    const { client } = engine();
    await expect(client.readDataByIdentifier(0xf191)).rejects.toBeInstanceOf(UdsNegativeResponseError);
    await expect(client.readDataByIdentifier(0xf191)).rejects.toMatchObject({ nrcName: "requestOutOfRange" });
  });

  it("repeats after busy and keeps only the target ECU's answer", async () => {
    const { client, link } = engine();
    const out = await client.readDataByIdentifiers([0x0100, 0x0101], { 0x0100: 2 });
    expect(out.map((v) => [v.did, bytesToHex(v.data, { upper: true })])).toEqual([
      [0x0100, "0C80"],
      [0x0101, "5A"],
    ]);
    expect(link.sent).toEqual(["2201000101", "2201000101"]);
  });

  it("sends tester present without expecting an answer", async () => {
    const { client } = engine();
    expect(await client.testerPresent()).toBe(false);
  });

  it("filters by ECU: another ECU sees only its own messages", async () => {
    const link = new TraceUdsLink(trace, "7e9");
    const request = hexToBytes("2201000101");
    expect(await link.exchange(request)).toEqual([]);
    expect((await link.exchange(request)).map((p) => bytesToHex(p, { upper: true }))).toEqual([
      "620100FFFF0101FF",
    ]);
  });
});
