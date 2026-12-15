import { describe, expect, it } from "vitest";
import { bytesToHex } from "../../src/bytes/index.js";
import { ElmDriver, ElmError, ElmUdsLink, UdsClient, WriteGate, physicalTarget } from "../../src/index.js";
import { fakeElm, type FakeElmOptions } from "../elm/fake-elm.js";

const hex = (b: Uint8Array) => bytesToHex(b, { upper: true, separator: " " });

async function initialized(
  opts: FakeElmOptions = {},
  driverOpts: ConstructorParameters<typeof ElmDriver>[1] = {},
) {
  const t = fakeElm({ ...opts, responses: { "0100": "7E8 06 41 00 BE 1F A8 13", ...opts.responses } });
  await t.open();
  const d = new ElmDriver(t, { timeoutMs: 1000, ...driverOpts });
  await d.initialize();
  t.commands.length = 0;
  return { t, d };
}

async function elmError(p: Promise<unknown>): Promise<ElmError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ElmError) return e;
    throw e;
  }
  throw new Error("expected an ElmError");
}

describe("ElmDriver.requestTo", () => {
  it("sets header and filter, then restores functional addressing", async () => {
    const { t, d } = await initialized({
      responses: {
        "22F190": "7E8 10 14 62 F1 90 4A 54 44\r7E8 21 42 41 33 48 45 31 30\r7E8 22 4A 31 32 33 34 35 36",
      },
    });
    const r = await d.requestTo({ tx: "7e0", rx: "7e8" }, "22F190");
    expect(r).toHaveLength(1);
    expect(hex(r[0]!.payload)).toBe("62 F1 90 4A 54 44 42 41 33 48 45 31 30 4A 31 32 33 34 35 36");
    expect(t.commands).toEqual(["ATSH7E0", "ATCRA7E8", "22F190", "ATCRA", "ATSH7DF"]);
  });

  it("keeps only the target's messages", async () => {
    const { d } = await initialized({ responses: { "22F190": "7E9 04 62 F1 90 01\r7E8 04 62 F1 90 02" } });
    const r = await d.requestTo({ tx: "7E0", rx: "7E8" }, "22F190");
    expect(r.map((x) => hex(x.payload))).toEqual(["62 F1 90 02"]);
  });

  it("returns [] on NO DATA and throws adapter errors (after restoring)", async () => {
    const { t, d } = await initialized({ responses: { "22F190": "NO DATA", "22F191": "CAN ERROR" } });
    expect(await d.requestTo({ tx: "7E0", rx: "7E8" }, "22F190")).toEqual([]);
    expect((await elmError(d.requestTo({ tx: "7E0", rx: "7E8" }, "22F191"))).code).toBe("CAN_ERROR");
    expect(t.commands.slice(-2)).toEqual(["ATCRA", "ATSH7DF"]);
  });

  it("gates state-changing services like request()", async () => {
    const { t, d } = await initialized();
    expect((await elmError(d.requestTo({ tx: "7E0", rx: "7E8" }, "1003"))).code).toBe("WRITE_BLOCKED");
    expect(t.commands).toEqual([]);
  });

  it("sends only services 10, 19, 22 and 3E", async () => {
    const { t, d } = await initialized(
      { responses: { "3E00": "7E8 02 7E 00", "1903FF": "7E8 03 59 03 FF" } },
      { allowWriteServices: true },
    );
    for (const req of ["2EF19001", "1401FFFF", "3101FF00", "2701", "2F010003", "04", "010C", "0902"]) {
      expect((await elmError(d.requestTo({ tx: "7E0", rx: "7E8" }, req))).code).toBe("WRITE_BLOCKED");
    }
    expect(t.commands).toEqual([]);
    expect(await d.requestTo({ tx: "7E0", rx: "7E8" }, "3E00")).toHaveLength(1);
    expect(await d.requestTo({ tx: "7E0", rx: "7E8" }, "1903FF")).toHaveLength(1);
  });

  it("does not use up a gate token on a refused request", async () => {
    const gate = new WriteGate();
    const { t, d } = await initialized({ responses: { "1003": "7E8 02 50 03" } }, { writeGate: gate });
    gate.open(1, 5000);
    expect((await elmError(d.requestTo({ tx: "7E0", rx: "7E8" }, "2EF19001"))).code).toBe("WRITE_BLOCKED");
    expect((await elmError(d.requestTo({ tx: "7C0", rx: "7C8" }, "1003"))).code).toBe("INVALID_REQUEST");
    const fresh = new ElmDriver(fakeElm(), { writeGate: gate });
    expect((await elmError(fresh.requestTo({ tx: "7E0", rx: "7E8" }, "1003"))).code).toBe("NOT_INITIALIZED");
    expect(t.commands).toEqual([]);
    expect(await d.requestTo({ tx: "7E0", rx: "7E8" }, "1003")).toHaveLength(1);
    expect((await elmError(d.requestTo({ tx: "7E0", rx: "7E8" }, "1003"))).code).toBe("WRITE_BLOCKED");
  });

  it("restores the headers even when the request is aborted", async () => {
    const { t, d } = await initialized({ hang: ["22F190"] });
    const ac = new AbortController();
    const p = d.requestTo({ tx: "7E0", rx: "7E8" }, "22F190", { signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    await expect(p).rejects.toThrow();
    expect(t.commands).toEqual(["ATSH7E0", "ATCRA7E8", "22F190", "ATI", "ATCRA", "ATSH7DF"]);
  });

  it("validates ids and needs an 11-bit CAN protocol", async () => {
    const { d } = await initialized();
    for (const target of [
      { tx: "800", rx: "808" },
      { tx: "7E0", rx: "7E" },
      { tx: "7E0", rx: "7E0" },
      { tx: "18DA10F1", rx: "18DAF110" },
      { tx: "7C0", rx: "7C8" },
      { tx: "7DF", rx: "7E7" },
      { tx: "7E8", rx: "7F0" },
      { tx: "7E0", rx: "7E9" },
    ]) {
      expect((await elmError(d.requestTo(target, "22F190"))).code).toBe("INVALID_REQUEST");
    }
    const k = await initialized({ dpn: "A5", responses: { "0100": "83 F1 10 41 00 BE 1F A8 13 C6" } });
    expect((await elmError(k.d.requestTo({ tx: "7E0", rx: "7E8" }, "22F190"))).code).toBe("INVALID_REQUEST");
    const fresh = new ElmDriver(fakeElm());
    expect((await elmError(fresh.requestTo({ tx: "7E0", rx: "7E8" }, "22F190"))).code).toBe(
      "NOT_INITIALIZED",
    );
  });

  it("restores the header before the next OBD request if the restore failed", async () => {
    const { t, d } = await initialized({
      responses: { ATCRA: ["?", "OK"], "22F190": "7E8 04 62 F1 90 01", "010C": "7E8 04 41 0C 1A F8" },
    });
    await d.requestTo({ tx: "7E0", rx: "7E8" }, "22F190");
    expect(t.commands).toEqual(["ATSH7E0", "ATCRA7E8", "22F190", "ATCRA"]);
    t.commands.length = 0;
    await d.request("010C");
    expect(t.commands).toEqual(["ATCRA", "ATSH7DF", "010C"]);
  });
});

describe("ElmUdsLink + UdsClient", () => {
  it("reads DTCs from one ECU through the adapter", async () => {
    const { t, d } = await initialized({ responses: { "1902FF": "7E8 07 59 02 FF 01 33 1C 2F" } });
    const client = new UdsClient(new ElmUdsLink(d, physicalTarget(0x7e0)), { minIntervalMs: 0 });
    const r = await client.readDtcsByStatusMask();
    expect(r.dtcs.map((x) => x.code)).toEqual(["P0133-1C"]);
    expect(t.commands).toContain("ATSH7E0");
  });

  it("session control needs both the client's and the driver's gate", async () => {
    const driverGate = new WriteGate();
    const clientGate = new WriteGate();
    const { d } = await initialized(
      { responses: { "1003": "7E8 06 50 03 00 32 01 F4" } },
      { writeGate: driverGate },
    );
    const client = new UdsClient(new ElmUdsLink(d, physicalTarget(0x7e0)), {
      minIntervalMs: 0,
      writeGate: clientGate,
    });
    clientGate.open(1, 5000);
    await expect(client.diagnosticSessionControl("extended")).rejects.toMatchObject({
      code: "WRITE_BLOCKED",
    });
    clientGate.open(1, 5000);
    driverGate.open(1, 5000);
    expect((await client.diagnosticSessionControl("extended")).timing).toEqual({ p2Ms: 50, p2StarMs: 5000 });
  });
});

describe("physicalTarget", () => {
  it("pairs request and response ids", () => {
    expect(physicalTarget(0x7e0)).toEqual({ tx: "7E0", rx: "7E8" });
    expect(physicalTarget(0x7e7)).toEqual({ tx: "7E7", rx: "7EF" });
    for (const tx of [0x7c0, 0x7df, 0x7e8, 0x7f8, 0x7e0 + 0.5]) expect(() => physicalTarget(tx)).toThrow();
  });
});
