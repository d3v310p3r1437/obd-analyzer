import { afterEach, describe, expect, it, vi } from "vitest";
import { bytesToHex, hexToBytes } from "../../src/bytes/index.js";
import { UdsClient, UdsError, UdsNegativeResponseError, WriteGate } from "../../src/index.js";
import { FakeUdsLink } from "./fake-link.js";

const hex = (b: Uint8Array) => bytesToHex(b, { upper: true, separator: " " });

function client(link: FakeUdsLink, opts: ConstructorParameters<typeof UdsClient>[1] = {}) {
  return new UdsClient(link, { minIntervalMs: 0, busyRetryDelayMs: 0, ...opts });
}

async function failure(p: Promise<unknown>): Promise<UdsError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof UdsError) return e;
    throw e;
  }
  throw new Error("expected a UdsError");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("UdsClient reads", () => {
  it("reads a DID", async () => {
    const link = new FakeUdsLink({ "22F190": [["62 F1 90 4A 54 44"]] });
    expect(hex(await client(link).readDataByIdentifier(0xf190))).toBe("4A 54 44");
    expect(link.sent).toEqual(["22F190"]);
    expect(link.timeouts).toEqual([2000]);
  });

  it("reads several DIDs in one request", async () => {
    const link = new FakeUdsLink({ "2201000101": [["62 01 00 AA BB 01 01 CC"]] });
    const out = await client(link).readDataByIdentifiers([0x0100, 0x0101], { 0x0100: 2 });
    expect(out.map((v) => hex(v.data))).toEqual(["AA BB", "CC"]);
  });

  it("refuses several DIDs without lengths before sending", async () => {
    const link = new FakeUdsLink({});
    const e = await failure(client(link).readDataByIdentifiers([0x0100, 0x0101]));
    expect(e.code).toBe("INVALID_REQUEST");
    for (const len of [-1, 1.5, Number.NaN]) {
      const bad = await failure(client(link).readDataByIdentifiers([0x0100, 0x0101], { 0x0100: len }));
      expect(bad.code).toBe("INVALID_REQUEST");
    }
    expect(link.sent).toEqual([]);
  });

  it("reads DTCs, the DTC count and supported DTCs", async () => {
    const link = new FakeUdsLink({
      "1902FF": [["59 02 FF 01 33 1C 2F"]],
      "1901FF": [["59 01 FF 01 00 01"]],
      "190A": [["59 0A FF 01 33 1C 2F C1 00 87 00"]],
      "190208": [["59 02 FF"]],
    });
    const c = client(link);
    expect((await c.readDtcsByStatusMask()).dtcs.map((d) => d.code)).toEqual(["P0133-1C"]);
    expect((await c.readDtcsByStatusMask(0x08)).dtcs).toEqual([]);
    expect((await c.reportNumberOfDtcByStatusMask()).count).toBe(1);
    expect((await c.reportSupportedDtcs()).dtcs).toHaveLength(2);
  });

  it("throws a negative response with its NRC", async () => {
    const link = new FakeUdsLink({ "22F190": [["7F 22 31"]] });
    const e = await failure(client(link).readDataByIdentifier(0xf190));
    expect(e).toBeInstanceOf(UdsNegativeResponseError);
    expect((e as UdsNegativeResponseError).nrc).toBe(0x31);
    expect((e as UdsNegativeResponseError).service).toBe(0x22);
  });

  it("reports no answer", async () => {
    const e = await failure(client(new FakeUdsLink({})).readDataByIdentifier(0xf190));
    expect(e.code).toBe("NO_RESPONSE");
  });

  it("ignores messages that do not belong to the request", async () => {
    const link = new FakeUdsLink({ "22F190": [["59 02 FF", "7F 19 31", "62 F1 90 01"]] });
    expect(hex(await client(link).readDataByIdentifier(0xf190))).toBe("01");
  });
});

describe("response pending (NRC 0x78)", () => {
  it("takes the final answer from the same batch", async () => {
    const link = new FakeUdsLink({ "1902FF": [["7F 19 78", "7F 19 78", "59 02 FF"]] });
    expect((await client(link).readDtcsByStatusMask()).dtcs).toEqual([]);
    expect(link.sent).toEqual(["1902FF"]);
  });

  it("waits with receive() using P2* until the final answer", async () => {
    const link = new FakeUdsLink({ "22F190": [["7F 22 78"]] }, [["7F 22 78"], ["62 F1 90 07"]]);
    expect(hex(await client(link, { p2StarMs: 3000 }).readDataByIdentifier(0xf190))).toBe("07");
    expect(link.receiveTimeouts).toEqual([3000, 3000]);
    expect(link.sent).toEqual(["22F190"]);
  });

  it("fails when nothing follows the pending answer", async () => {
    const link = new FakeUdsLink({ "22F190": [["7F 22 78"]] }, []);
    expect((await failure(client(link).readDataByIdentifier(0xf190))).code).toBe("RESPONSE_PENDING_TIMEOUT");
  });

  it("fails when the link cannot wait", async () => {
    const link = new FakeUdsLink({ "22F190": [["7F 22 78"]] });
    expect((await failure(client(link).readDataByIdentifier(0xf190))).code).toBe("RESPONSE_PENDING_TIMEOUT");
  });

  it("gives up after maxPendingMs", async () => {
    vi.useFakeTimers();
    const link = new FakeUdsLink({ "22F190": [["7F 22 78"]] }, []);
    link.receive = async () => {
      vi.advanceTimersByTime(600);
      return [hexToBytes("7F2278")];
    };
    const e = await failure(client(link, { maxPendingMs: 1000 }).readDataByIdentifier(0xf190));
    expect(e.code).toBe("RESPONSE_PENDING_TIMEOUT");
  });

  it("returns a negative answer that follows the pending one", async () => {
    const link = new FakeUdsLink({ "22F190": [["7F 22 78", "7F 22 22"]] });
    const e = await failure(client(link).readDataByIdentifier(0xf190));
    expect((e as UdsNegativeResponseError).nrcName).toBe("conditionsNotCorrect");
  });
});

describe("busy, repeat request (NRC 0x21)", () => {
  it("repeats the request", async () => {
    const link = new FakeUdsLink({ "22F190": [["7F 22 21"], ["7F 22 21"], ["62 F1 90 01"]] });
    expect(hex(await client(link).readDataByIdentifier(0xf190))).toBe("01");
    expect(link.sent).toEqual(["22F190", "22F190", "22F190"]);
  });

  it("does not repeat a gated session request", async () => {
    const link = new FakeUdsLink({ "1003": [["7F 10 21"], ["50 03"]] });
    const gate = new WriteGate();
    gate.open(1, 5000);
    const e = await failure(client(link, { writeGate: gate }).diagnosticSessionControl("extended"));
    expect((e as UdsNegativeResponseError).nrc).toBe(0x21);
    expect(link.sent).toEqual(["1003"]);
  });

  it("gives up after busyRetries", async () => {
    const link = new FakeUdsLink({ "22F190": [["7F 22 21"]] });
    const e = await failure(client(link, { busyRetries: 1 }).readDataByIdentifier(0xf190));
    expect((e as UdsNegativeResponseError).nrc).toBe(0x21);
    expect(link.sent).toHaveLength(2);
  });
});

describe("TesterPresent", () => {
  it("suppresses the positive response by default", async () => {
    const link = new FakeUdsLink({});
    expect(await client(link).testerPresent()).toBe(false);
    expect(link.sent).toEqual(["3E80"]);
  });

  it("returns true on an answer and throws on errors", async () => {
    const link = new FakeUdsLink({ "3E00": [["7E 00"]], "3E80": [["7F 3E 12"]] });
    expect(await client(link).testerPresent({ suppressResponse: false })).toBe(true);
    expect((await failure(client(link).testerPresent())).code).toBe("NEGATIVE_RESPONSE");
  });
});

describe("DiagnosticSessionControl (state-changing)", () => {
  it("is refused without a write gate, before anything is sent", async () => {
    const link = new FakeUdsLink({ "1003": [["50 03 00 32 01 F4"]] });
    expect((await failure(client(link).diagnosticSessionControl("extended"))).code).toBe("WRITE_BLOCKED");
    const closed = new WriteGate();
    expect((await failure(client(link, { writeGate: closed }).diagnosticSessionControl(3))).code).toBe(
      "WRITE_BLOCKED",
    );
    expect(link.sent).toEqual([]);
  });

  it("runs through an open gate and adopts the ECU timing", async () => {
    const link = new FakeUdsLink({ "1003": [["50 03 0B B8 03 E8"]] });
    const gate = new WriteGate();
    gate.open(1, 5000);
    const c = client(link, { writeGate: gate });
    expect(await c.diagnosticSessionControl("extended")).toEqual({
      session: 3,
      timing: { p2Ms: 3000, p2StarMs: 10000 },
    });
    expect(c.timing).toEqual({ p2Ms: 3000, p2StarMs: 10000 });
    // The gate let exactly one request through.
    expect((await failure(c.diagnosticSessionControl("extended"))).code).toBe("WRITE_BLOCKED");
  });
});

describe("DiagnosticSessionControl limits", () => {
  it("allows only the default and extended sessions, before using the gate", async () => {
    const link = new FakeUdsLink({});
    const gate = new WriteGate();
    gate.open(1, 5000);
    const c = client(link, { writeGate: gate });
    for (const session of [0x02, 0x04, 0x40]) {
      expect((await failure(c.diagnosticSessionControl(session))).code).toBe("INVALID_REQUEST");
    }
    expect(link.sent).toEqual([]);
    expect(gate.tryConsume()).toBe(true);
  });

  it("bounds adopted timing and restores the defaults in the default session", async () => {
    const link = new FakeUdsLink({ "1003": [["50 03 FF FF FF FF"]], "1001": [["50 01 00 32 01 F4"]] });
    const gate = new WriteGate();
    gate.open(2, 5000);
    const c = client(link, { writeGate: gate, maxPendingMs: 20000 });
    await c.diagnosticSessionControl("extended");
    expect(c.timing).toEqual({ p2Ms: 5000, p2StarMs: 20000 });
    await c.diagnosticSessionControl("default");
    expect(c.timing).toEqual({ p2Ms: 2000, p2StarMs: 5000 });
  });
});

describe("options", () => {
  it("rejects retry and interval values that are not whole non-negative numbers", () => {
    for (const opts of [
      { busyRetries: -1 },
      { busyRetries: 1.5 },
      { busyRetries: Number.POSITIVE_INFINITY },
      { busyRetryDelayMs: -1 },
      { busyRetryDelayMs: Number.NaN },
      { minIntervalMs: Number.NaN },
      { minIntervalMs: -1 },
      { minIntervalMs: 150.5 },
    ]) {
      expect(() => new UdsClient(new FakeUdsLink({}), opts)).toThrow(RangeError);
    }
  });
});

describe("raw requests", () => {
  it("allows read services only", async () => {
    const link = new FakeUdsLink({ "22F190": [["62 F1 90 01"]] });
    const c = client(link);
    expect(hex(await c.request(hexToBytes("22F190")))).toBe("62 F1 90 01");
    for (const req of ["2EF19001", "1003", "1401FFFF", "2701", "3101FF00", "2F010003"]) {
      expect((await failure(c.request(hexToBytes(req)))).code).toBe("WRITE_BLOCKED");
    }
    expect((await failure(c.request(new Uint8Array(0)))).code).toBe("INVALID_REQUEST");
  });
});

describe("pacing", () => {
  it("keeps at most 10 requests per second", async () => {
    vi.useFakeTimers();
    const link = new FakeUdsLink({ "22F190": [["62 F1 90 01"]] });
    const times: number[] = [];
    const exchange = link.exchange.bind(link);
    link.exchange = async (req, opts) => {
      times.push(Date.now());
      return exchange(req, opts);
    };
    const c = new UdsClient(link);
    const all = Promise.all([0, 1, 2].map(() => c.readDataByIdentifier(0xf190)));
    await vi.advanceTimersByTimeAsync(1000);
    await all;
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(100);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(100);
  });

  it("rejects a too short interval and stops on abort", async () => {
    expect(() => new UdsClient(new FakeUdsLink({}), { minIntervalMs: 50 })).toThrow(RangeError);
    const ac = new AbortController();
    ac.abort();
    const c = client(new FakeUdsLink({ "22F190": [["62 F1 90 01"]] }));
    await expect(c.readDataByIdentifier(0xf190, { signal: ac.signal })).rejects.toThrow();
  });
});
