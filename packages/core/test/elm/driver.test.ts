import { afterEach, describe, expect, it, vi } from "vitest";
import { bytesToHex, hexToBytes } from "../../src/bytes/index.js";
import { ElmDriver, ElmError } from "../../src/elm/index.js";
import { TransportTimeoutError } from "../../src/transport/index.js";
import { fakeElm, type FakeElmOptions } from "./fake-elm.js";

async function connected(
  opts: FakeElmOptions = {},
  driverOpts: ConstructorParameters<typeof ElmDriver>[1] = {},
) {
  const t = fakeElm(opts);
  await t.open();
  const d = new ElmDriver(t, { timeoutMs: 1000, ...driverOpts });
  return { t, d };
}

const hex = (b: Uint8Array) => bytesToHex(b, { upper: true, separator: " " });

afterEach(() => {
  vi.useRealTimers();
});

describe("ElmDriver.initialize", () => {
  it("runs the init sequence and detects the protocol", async () => {
    const { t, d } = await connected({ responses: { "0100": "SEARCHING...\r7E8 06 41 00 BE 1F A8 13" } });
    const info = await d.initialize();
    expect(t.commands).toEqual([
      "ATZ",
      "ATE0",
      "ATL0",
      "ATS1",
      "ATH1",
      "ATAT1",
      "ATI",
      "AT@1",
      "STI",
      "ATSP0",
      "0100",
      "ATDPN",
    ]);
    expect(info.adapter).toMatchObject({ chip: "ELM327", version: "1.5", suspectedClone: true });
    expect(info.protocol).toMatchObject({ id: 6, can: true, idBits: 11, auto: true });
    expect(info.vehicleResponded).toBe(true);
    expect(d.protocol?.id).toBe(6);
  });

  it("uses a fixed protocol when configured", async () => {
    const { t, d } = await connected(
      { dpn: "6", responses: { "0100": "7E8 06 41 00 BE 1F A8 13" } },
      { protocol: 6 },
    );
    const info = await d.initialize();
    expect(t.commands).toContain("ATSP6");
    expect(info.protocol).toMatchObject({ id: 6, auto: false });
  });

  it("can skip the vehicle probe (e.g. ignition state unknown)", async () => {
    const { t, d } = await connected();
    const info = await d.initialize({ probeVehicle: false });
    expect(t.commands).not.toContain("0100");
    expect(info.protocol).toBeNull();
    expect(info.vehicleResponded).toBe(false);
  });

  it("reports no vehicle when UNABLE TO CONNECT", async () => {
    const { d } = await connected({ dpn: "A0", responses: { "0100": "SEARCHING...\rUNABLE TO CONNECT" } });
    const info = await d.initialize();
    expect(info.vehicleResponded).toBe(false);
    expect(info.protocol).toBeNull();
  });

  it("falls back to explicit K-Line protocols when the automatic search fails", async () => {
    const { t, d } = await connected({
      dpn: "4",
      responses: {
        "0100": [
          "SEARCHING...\rUNABLE TO CONNECT",
          "BUS INIT: ...ERROR",
          "BUS INIT: ...OK\r86 F1 10 41 00 BE 1F A8 13 C6",
        ],
      },
    });
    const info = await d.initialize({ protocolFallback: [5, 4, 3], retryDelayMs: 0 });
    expect(t.commands.filter((c) => c.startsWith("ATSP") || c === "0100")).toEqual([
      "ATSP0",
      "0100",
      "ATSP5",
      "0100",
      "ATSP4",
      "0100",
    ]);
    expect(info.vehicleResponded).toBe(true);
    expect(info.protocol).toMatchObject({ id: 4, can: false, auto: false });
  });

  it("reports no vehicle when every fallback protocol fails", async () => {
    const { t, d } = await connected({ responses: { "0100": ["UNABLE TO CONNECT", "BUS INIT: ...ERROR"] } });
    const info = await d.initialize({ protocolFallback: [5, 3], retryDelayMs: 0 });
    expect(info.vehicleResponded).toBe(false);
    expect(info.protocol).toBeNull();
    expect(t.commands.filter((c) => c === "0100")).toHaveLength(3);
  });

  it("does not fall back when the vehicle simply answers NO DATA", async () => {
    const { t, d } = await connected({ responses: { "0100": "NO DATA" } });
    await d.initialize({ protocolFallback: [5], retryDelayMs: 0 });
    expect(t.commands).not.toContain("ATSP5");
  });

  it("decodes K-Line (KWP) responses with headers and checksum", async () => {
    const { d } = await connected({
      dpn: "A5",
      responses: { "0100": "SEARCHING...\r86 F1 10 41 00 BE 1F A8 13 C6", "010C": "84 F1 10 41 0C 1A F8 C6" },
    });
    await d.initialize();
    const r = await d.request("010C");
    expect(r.map((x) => [x.ecu, hex(x.payload)])).toEqual([["10", "41 0C 1A F8"]]);
  });

  it("detects STN chips", async () => {
    const { d } = await connected({
      version: "ELM327 v1.4b",
      sti: "STN1110 v4.3.1",
      responses: { "0100": "7E8 06 41 00 BE 1F A8 13" },
    });
    const info = await d.initialize();
    expect(info.adapter).toMatchObject({
      chip: "STN",
      version: "1.4b",
      stn: "STN1110 v4.3.1",
      suspectedClone: false,
    });
  });

  it("does not flag a plausible genuine version", async () => {
    const { d } = await connected({
      version: "ELM327 v2.2",
      responses: { "0100": "7E8 06 41 00 BE 1F A8 13" },
    });
    const info = await d.initialize();
    expect(info.adapter).toMatchObject({ chip: "ELM327", version: "2.2", suspectedClone: false });
  });

  it("flags adapters that fail AT@1", async () => {
    const { d } = await connected({ version: "ELM327 v2.1", responses: { "AT@1": "?", "0100": "NO DATA" } });
    const info = await d.initialize();
    expect(info.adapter.suspectedClone).toBe(true);
    expect(info.adapter.cloneReasons.join(" ")).toMatch(/AT@1/);
  });

  it("tolerates garbage before the ATZ banner", async () => {
    const { d } = await connected({ responses: { ATZ: "ÿþ\r\rELM327 v1.5", "0100": "NO DATA" } });
    const info = await d.initialize();
    expect(info.adapter.version).toBe("1.5");
  });

  it("fails when a setting is rejected", async () => {
    const { d } = await connected({ responses: { ATH1: "?" } });
    await expect(d.initialize()).rejects.toMatchObject({ code: "UNKNOWN_COMMAND" });
  });

  it("fails when the adapter is not an ELM327", async () => {
    const { d } = await connected({ version: "HELLO", responses: { ATZ: "\r\rHELLO" } });
    await expect(d.initialize()).rejects.toBeInstanceOf(ElmError);
  });
});

describe("ElmDriver.request", () => {
  it("returns reassembled responses", async () => {
    const { d } = await connected({
      responses: {
        "0100": "7E8 06 41 00 BE 1F A8 13",
        "0902": "7E8 10 14 49 02 01 31 44 34\r7E8 21 47 50 30 30 52 35 35\r7E8 22 42 31 32 33 34 35 36",
      },
    });
    await d.initialize();
    const r = await d.request(hexToBytes("0902"));
    expect(r[0]!.ecu).toBe("7E8");
    expect(hex(r[0]!.payload).startsWith("49 02 01 31")).toBe(true);
  });

  it("accepts hex strings", async () => {
    const { d } = await connected({
      responses: { "0100": "7E8 06 41 00 BE 1F A8 13", "010C": "7E8 04 41 0C 1A F8" },
    });
    await d.initialize();
    expect(hex((await d.request("01 0C"))[0]!.payload)).toBe("41 0C 1A F8");
  });

  it("NO DATA -> []", async () => {
    const { d } = await connected({ responses: { "0100": "7E8 06 41 00 BE 1F A8 13" } });
    await d.initialize();
    await expect(d.request("0142")).resolves.toEqual([]);
  });

  it("adapter errors -> ElmError with code", async () => {
    const { d } = await connected({
      responses: { "0100": "7E8 06 41 00 BE 1F A8 13", "010C": "BUFFER FULL" },
    });
    await d.initialize();
    await expect(d.request("010C")).rejects.toMatchObject({ name: "ElmError", code: "BUFFER_FULL" });
  });

  it("requires initialize() first", async () => {
    const { d } = await connected({ responses: { "010C": "7E8 04 41 0C 1A F8" } });
    await expect(d.request("010C")).rejects.toMatchObject({ code: "NOT_INITIALIZED" });
  });

  it("rejects malformed requests without sending anything", async () => {
    const { t, d } = await connected({ responses: { "0100": "7E8 06 41 00 BE 1F A8 13" } });
    await d.initialize();
    const n = t.commands.length;
    for (const bad of ["", "0", "ATZ", "01 0C\rATZ", "0102030405060708"]) {
      await expect(d.request(bad)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }
    await expect(d.request(new Uint8Array(0))).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(t.commands.length).toBe(n);
  });

  it("blocks services that change ECU state unless explicitly allowed", async () => {
    const { t, d } = await connected({
      responses: { "0100": "7E8 06 41 00 BE 1F A8 13", "04": "7E8 01 44" },
    });
    await d.initialize();
    const n = t.commands.length;
    for (const req of ["04", "14FFFFFF", "1003", "2701", "2EF19000", "2F", "3101"]) {
      await expect(d.request(req)).rejects.toMatchObject({ code: "WRITE_BLOCKED" });
    }
    expect(t.commands.length).toBe(n);
  });

  it("allows write services only with allowWriteServices", async () => {
    const { d } = await connected(
      { responses: { "0100": "7E8 06 41 00 BE 1F A8 13", "04": "7E8 01 44" } },
      { allowWriteServices: true },
    );
    await d.initialize();
    expect(hex((await d.request("04"))[0]!.payload)).toBe("44");
  });

  it("serialises concurrent commands", async () => {
    const { t, d } = await connected({
      responses: {
        "0100": "7E8 06 41 00 BE 1F A8 13",
        "010C": "7E8 04 41 0C 1A F8",
        "010D": "7E8 03 41 0D 2A",
      },
    });
    await d.initialize();
    const [a, b] = await Promise.all([d.request("010C"), d.request("010D")]);
    expect(hex(a[0]!.payload)).toBe("41 0C 1A F8");
    expect(hex(b[0]!.payload)).toBe("41 0D 2A");
    expect(t.commands.slice(-2)).toEqual(["010C", "010D"]);
  });

  it("times out, then resynchronises before the next command", async () => {
    const { t, d } = await connected(
      { hang: ["010C"], responses: { "0100": "7E8 06 41 00 BE 1F A8 13", "010D": "7E8 03 41 0D 2A" } },
      { timeoutMs: 50 },
    );
    await d.initialize();
    await expect(d.request("010C")).rejects.toBeInstanceOf(TransportTimeoutError);
    const r = await d.request("010D");
    expect(hex(r[0]!.payload)).toBe("41 0D 2A");
    // Resync uses ATI, never an empty line: a bare CR makes a real ELM327 repeat the last command.
    expect(t.commands.slice(-2)).toEqual(["ATI", "010D"]);
  });

  it("honours AbortSignal", async () => {
    const { d } = await connected({ hang: ["010C"], responses: { "0100": "7E8 06 41 00 BE 1F A8 13" } });
    await d.initialize();
    const ac = new AbortController();
    const p = d.request("010C", { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("ElmDriver.isSimulator", () => {
  it("true only when the adapter answers the obdsim handshake", async () => {
    const sim = await connected({ responses: { "AT#OBDSIM": "OBDSIM v0.1" } });
    await expect(sim.d.isSimulator()).resolves.toBe(true);
    const real = await connected({ responses: { "AT#OBDSIM": "?" } });
    await expect(real.d.isSimulator()).resolves.toBe(false);
    const garbage = await connected({ responses: { "AT#OBDSIM": "OK" } });
    await expect(garbage.d.isSimulator()).resolves.toBe(false);
  });
});

describe("ElmDriver.readVoltage", () => {
  it("parses ATRV", async () => {
    const { d } = await connected();
    await expect(d.readVoltage()).resolves.toBe(12.6);
  });

  it("returns null for unparseable output", async () => {
    const { d } = await connected({ responses: { ATRV: "?" } });
    await expect(d.readVoltage()).resolves.toBeNull();
  });
});
