import { afterEach, describe, expect, it, vi } from "vitest";
import { utf8Decode, utf8Encode } from "../../src/bytes/index.js";
import {
  BleTransport,
  KNOWN_ADAPTER_PROFILES,
  backoffDelays,
  connectWithRetry,
  expandUuid,
  isLikelyObdAdapter,
  selectGattProfile,
} from "../../src/ble/index.js";
import { BufferedReader, TransportClosedError, TransportError } from "../../src/transport/index.js";
import { char, FakeLink } from "./fake-link.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("expandUuid", () => {
  it("expands 16-bit UUIDs and lower-cases 128-bit ones", () => {
    expect(expandUuid("FFF0")).toBe("0000fff0-0000-1000-8000-00805f9b34fb");
    expect(expandUuid("0xffe1")).toBe("0000ffe1-0000-1000-8000-00805f9b34fb");
    expect(expandUuid("E7810A71-73AE-499D-8C15-FAA9AEF0C3F2")).toBe("e7810a71-73ae-499d-8c15-faa9aef0c3f2");
    expect(() => expandUuid("xyz")).toThrow(RangeError);
  });
});

describe("selectGattProfile", () => {
  it("picks the common FFF0 profile (notify FFF1, write FFF2)", () => {
    const p = selectGattProfile([
      char("1800", "2a00", {}),
      char("fff0", "fff1", { notify: true }),
      char("fff0", "fff2", { writeWithoutResponse: true, writeWithResponse: true }),
    ]);
    expect(p).toMatchObject({
      serviceUuid: expandUuid("fff0"),
      notifyUuid: expandUuid("fff1"),
      writeUuid: expandUuid("fff2"),
      writeWithResponse: true,
      source: "known",
      profileId: "fff0",
      verified: false,
    });
  });

  it("supports a single characteristic used for both directions (FFE0/FFE1)", () => {
    const p = selectGattProfile([char("ffe0", "ffe1", { notify: true, writeWithoutResponse: true })]);
    expect(p).toMatchObject({
      notifyUuid: expandUuid("ffe1"),
      writeUuid: expandUuid("ffe1"),
      writeWithResponse: false,
    });
  });

  it("falls back to a heuristic for unknown adapters and skips standard services", () => {
    const p = selectGattProfile([
      char("180a", "2a29", { notify: true, writeWithResponse: true }), // device information: ignored
      char("12345678-1234-1234-1234-123456789abc", "aaaa", { indicate: true }),
      char("12345678-1234-1234-1234-123456789abc", "bbbb", { writeWithResponse: true }),
    ]);
    expect(p).toMatchObject({
      source: "heuristic",
      notifyUuid: expandUuid("aaaa"),
      writeUuid: expandUuid("bbbb"),
    });
  });

  it("returns null when nothing usable exists", () => {
    expect(selectGattProfile([char("fff0", "fff1", { notify: true })])).toBeNull();
    expect(selectGattProfile([])).toBeNull();
  });

  it("all known profiles are marked unverified until checked with real adapters (P0-07)", () => {
    expect(KNOWN_ADAPTER_PROFILES.every((p) => p.verified === false)).toBe(true);
  });
});

describe("isLikelyObdAdapter", () => {
  it.each([
    "OBDII",
    "vLinker MC-IOS",
    "OBDLink CX",
    "IOS-Vlink",
    "V-LINK",
    "Android-Vlink",
    "ELM327 BLE",
    "KONNWEI",
    "Viecar",
    "iCar Pro",
  ])("%s", (name) => {
    expect(isLikelyObdAdapter({ id: "x", name, serviceUuids: [] })).toBe(true);
  });

  it("recognises known service UUIDs without a name", () => {
    expect(isLikelyObdAdapter({ id: "x", name: null, serviceUuids: ["FFF0"] })).toBe(true);
  });

  it("ignores unrelated devices", () => {
    expect(isLikelyObdAdapter({ id: "x", name: "Galaxy Buds", serviceUuids: ["180F"] })).toBe(false);
    expect(isLikelyObdAdapter({ id: "x", name: null, serviceUuids: [] })).toBe(false);
  });
});

describe("BleTransport", () => {
  const chars = [
    char("fff0", "fff1", { notify: true }),
    char("fff0", "fff2", { writeWithoutResponse: true }),
  ];

  it("connects, subscribes and exchanges data", async () => {
    const link = new FakeLink(chars);
    link.onWrite = () => link.push(utf8Encode("ELM327 v1.5\r\r>"));
    const t = new BleTransport(link, "dev-1");
    await t.open();
    expect(t.isOpen).toBe(true);
    expect(link.subscribed).toBe(true);
    expect(t.profile?.writeUuid).toBe(expandUuid("fff2"));
    await t.write(utf8Encode("ATI\r"));
    const r = new BufferedReader(t);
    expect(utf8Decode(await r.readUntil(0x3e, { timeoutMs: 100 }))).toBe("ELM327 v1.5\r\r>");
    expect(link.writes[0]).toMatchObject({ char: expandUuid("fff2"), withResponse: false });
    await t.close();
    expect(link.connected).toBe(false);
    expect(t.isOpen).toBe(false);
  });

  it("splits writes to the negotiated MTU", async () => {
    const link = new FakeLink(chars);
    const t = new BleTransport(link, "dev-1", { mtu: 23 });
    await t.open();
    await t.write(new Uint8Array(50));
    expect(link.writes.map((w) => w.data.length)).toEqual([20, 20, 10]);
  });

  it("uses a larger MTU when the link grants it", async () => {
    const link = new FakeLink(chars);
    const t = new BleTransport(link, "dev-1", { mtu: 512 });
    await t.open();
    await t.write(new Uint8Array(300));
    expect(link.writes.map((w) => w.data.length)).toEqual([182, 118]);
  });

  it("fails open when no usable characteristics exist and disconnects", async () => {
    const link = new FakeLink([char("1800", "2a00", {})]);
    const t = new BleTransport(link, "dev-1");
    await expect(t.open()).rejects.toBeInstanceOf(TransportError);
    expect(link.connected).toBe(false);
  });

  it("an unexpected disconnect fails pending reads with TransportClosedError", async () => {
    const link = new FakeLink(chars);
    const t = new BleTransport(link, "dev-1");
    await t.open();
    const assertion = expect(t.read()).rejects.toBeInstanceOf(TransportClosedError);
    link.dropConnection();
    await assertion;
    expect(t.isOpen).toBe(false);
  });

  it("a notification error also closes the transport", async () => {
    const link = new FakeLink(chars);
    const t = new BleTransport(link, "dev-1");
    await t.open();
    const assertion = expect(t.read()).rejects.toBeInstanceOf(TransportClosedError);
    link.failNotify(new Error("gatt 133"));
    await assertion;
  });

  it("write before open and double open are errors", async () => {
    const link = new FakeLink(chars);
    const t = new BleTransport(link, "dev-1");
    await expect(t.write(Uint8Array.of(1))).rejects.toBeInstanceOf(TransportError);
    await expect(t.read()).rejects.toBeInstanceOf(TransportError);
    await t.open();
    await expect(t.open()).rejects.toBeInstanceOf(TransportError);
    await t.close();
    await t.close(); // idempotent
  });
});

describe("reconnect policy", () => {
  it("exponential backoff with a cap", () => {
    expect(backoffDelays({ attempts: 5, initialMs: 500, maxMs: 3000 })).toEqual([500, 1000, 2000, 3000]);
    expect(backoffDelays({ attempts: 1, initialMs: 500, maxMs: 3000 })).toEqual([]);
  });

  it("connectWithRetry retries and succeeds", async () => {
    const link = new FakeLink([
      char("fff0", "fff1", { notify: true }),
      char("fff0", "fff2", { writeWithResponse: true }),
    ]);
    link.failConnects = 2;
    const t = await connectWithRetry(() => new BleTransport(link, "dev-1"), {
      attempts: 3,
      initialMs: 0,
      maxMs: 0,
    });
    expect(t.isOpen).toBe(true);
    expect(link.connectAttempts).toBe(3);
  });

  it("connectWithRetry gives up after the last attempt", async () => {
    const link = new FakeLink([]);
    link.failConnects = 5;
    await expect(
      connectWithRetry(() => new BleTransport(link, "dev-1"), { attempts: 2, initialMs: 0, maxMs: 0 }),
    ).rejects.toThrow("connect failed");
    expect(link.connectAttempts).toBe(2);
  });

  it("connectWithRetry stops on abort", async () => {
    const link = new FakeLink([]);
    link.failConnects = 5;
    const ac = new AbortController();
    ac.abort();
    await expect(
      connectWithRetry(
        () => new BleTransport(link, "dev-1"),
        { attempts: 3, initialMs: 0, maxMs: 0 },
        ac.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
