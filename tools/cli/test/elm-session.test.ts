import { describe, expect, it } from "vitest";
import { bytesToHex, utf8Decode } from "@obda/core";
import { ElmError, ElmSession } from "../src/elm-session.js";
import { fakeElm as unopenedFakeElm } from "./fake-elm.js";

// MemoryTransport.open() completes synchronously, so the fake is ready immediately.
function fakeElm(responses: Record<string, string>) {
  const t = unopenedFakeElm(responses);
  void t.open();
  return t;
}

const VIN_HEADERS = "7E8 10 14 49 02 01 31 44 34\r7E8 21 47 50 30 30 52 35 35\r7E8 22 42 31 32 33 34 35 36";

describe("ElmSession", () => {
  it("initialises with echo off and headers on", async () => {
    const t = fakeElm({});
    const s = new ElmSession(t, { timeoutMs: 1000 });
    await s.init();
    const sent = t.written.map((w) => utf8Decode(w).trim());
    expect(sent).toEqual(["ATZ", "ATE0", "ATL0", "ATS1", "ATH1", "ATSP0"]);
  });

  it("returns single-frame responses per ECU", async () => {
    const s = new ElmSession(fakeElm({ "010C": "SEARCHING...\r7E8 04 41 0C 1A F8\r7E9 04 41 0C 1A F0" }));
    await s.init();
    const r = await s.request("010C");
    expect(r.map((x) => [x.ecu, bytesToHex(x.payload)])).toEqual([
      ["7E8", "410c1af8"],
      ["7E9", "410c1af0"],
    ]);
  });

  it("reassembles multi-frame ISO-TP responses", async () => {
    const s = new ElmSession(fakeElm({ "0902": VIN_HEADERS }));
    await s.init();
    const [r] = await s.request("0902");
    expect(r!.ecu).toBe("7E8");
    expect(bytesToHex(r!.payload)).toBe("4902013144344750303052353542313233343536");
  });

  it("ignores padding bytes after the ISO-TP length", async () => {
    const s = new ElmSession(fakeElm({ "010D": "7E8 03 41 0D 00 AA AA AA AA" }));
    await s.init();
    const [r] = await s.request("010D");
    expect(bytesToHex(r!.payload)).toBe("410d00");
  });

  it("returns [] for NO DATA", async () => {
    const s = new ElmSession(fakeElm({}));
    await s.init();
    await expect(s.request("0142")).resolves.toEqual([]);
  });

  it.each(["UNABLE TO CONNECT", "CAN ERROR", "?", "BUS INIT: ...ERROR", "STOPPED"])(
    "throws ElmError for %s",
    async (msg) => {
      const s = new ElmSession(fakeElm({ "010C": msg }));
      await s.init();
      await expect(s.request("010C")).rejects.toBeInstanceOf(ElmError);
    },
  );

  it("rejects non-hex requests before sending (no AT injection)", async () => {
    const t = fakeElm({});
    const s = new ElmSession(t);
    await s.init();
    const before = t.written.length;
    await expect(s.request("ATSH7E0")).rejects.toThrow();
    await expect(s.request("01 0C\rATZ")).rejects.toThrow();
    expect(t.written.length).toBe(before);
  });

  it("refuses write services (CLI is read-only)", async () => {
    const s = new ElmSession(fakeElm({ "04": "44" }));
    await s.init();
    for (const req of ["04", "14FFFFFF", "2EF19000", "2F", "3101", "2701", "1003"]) {
      await expect(s.request(req)).rejects.toThrow(/read-only/);
    }
  });

  it("fails on a malformed consecutive frame sequence", async () => {
    const s = new ElmSession(fakeElm({ "0902": "7E8 10 14 49 02 01 31 44 34\r7E8 23 47 50 30 30 52 35 35" }));
    await s.init();
    await expect(s.request("0902")).rejects.toBeInstanceOf(ElmError);
  });
});
