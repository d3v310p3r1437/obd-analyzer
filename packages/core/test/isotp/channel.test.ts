import { describe, expect, it } from "vitest";
import {
  IsoTpChannel,
  IsoTpError,
  MemoryCanBus,
  OBD_FUNCTIONAL_ID_11,
  obdPhysicalIds29,
  type CanFrame,
} from "../../src/isotp/index.js";

const seq = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 13) & 0xff);

describe("IsoTpChannel over MemoryCanBus", () => {
  it("tester <-> ECU exchange with multi-frame both ways (11-bit)", async () => {
    const bus = new MemoryCanBus();
    const tester = new IsoTpChannel(bus, { txId: 0x7e0, rxId: 0x7e8 });
    const ecu = new IsoTpChannel(bus, { txId: 0x7e8, rxId: 0x7e0, blockSize: 3, stMinMs: 1 });

    const ecuRx = ecu.receive({ timeoutMs: 1000 });
    await tester.send(seq(50));
    expect(await ecuRx).toEqual(seq(50));

    const testerRx = tester.receive({ timeoutMs: 1000 });
    await ecu.send(seq(100));
    expect(await testerRx).toEqual(seq(100));

    tester.close();
    ecu.close();
  });

  it("29-bit normal fixed addressing", async () => {
    const bus = new MemoryCanBus();
    const ids = obdPhysicalIds29(0x10);
    expect(ids).toEqual({ txId: 0x18da10f1, rxId: 0x18daf110 });
    const tester = new IsoTpChannel(bus, { ...ids, extended: true });
    const ecu = new IsoTpChannel(bus, { txId: ids.rxId, rxId: ids.txId, extended: true });
    const rx = ecu.receive({ timeoutMs: 1000 });
    await tester.send(seq(30));
    expect(await rx).toEqual(seq(30));
    const frames: CanFrame[] = bus.log;
    expect(frames.every((f) => f.extended)).toBe(true);
  });

  it("ignores frames for other ids and of the other id size", async () => {
    const bus = new MemoryCanBus();
    const tester = new IsoTpChannel(bus, { txId: 0x7e0, rxId: 0x7e8 });
    const rx = tester.receive({ timeoutMs: 100 });
    await bus.send({ id: 0x7e9, extended: false, data: Uint8Array.of(0x02, 0x41, 0x00) });
    await bus.send({ id: 0x7e8, extended: true, data: Uint8Array.of(0x02, 0x41, 0x00) });
    await expect(rx).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("send fails with TIMEOUT_BS when nobody answers the first frame", async () => {
    const bus = new MemoryCanBus();
    const tester = new IsoTpChannel(bus, { txId: 0x7e0, rxId: 0x7e8, timings: { nBsMs: 50 } });
    await expect(tester.send(seq(20))).rejects.toMatchObject({ code: "TIMEOUT_BS" });
  });

  it("functional single-frame request", async () => {
    const bus = new MemoryCanBus();
    const tester = new IsoTpChannel(bus, { txId: OBD_FUNCTIONAL_ID_11, rxId: 0x7e8 });
    await tester.send(Uint8Array.of(0x01, 0x00));
    expect(bus.log[0]).toMatchObject({ id: 0x7df, extended: false });
    // Functional addressing cannot carry multi-frame requests.
    await expect(tester.send(seq(10))).rejects.toBeInstanceOf(IsoTpError);
  });

  it("abort and closed channel", async () => {
    const bus = new MemoryCanBus();
    const ch = new IsoTpChannel(bus, { txId: 0x7e0, rxId: 0x7e8 });
    const ac = new AbortController();
    const p = ch.receive({ signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    const p2 = ch.receive();
    ch.close();
    await expect(p2).rejects.toMatchObject({ code: "CLOSED" });
    await expect(ch.send(Uint8Array.of(1))).rejects.toMatchObject({ code: "CLOSED" });
  });

  it("queues messages that arrive before receive()", async () => {
    const bus = new MemoryCanBus();
    const ch = new IsoTpChannel(bus, { txId: 0x7e0, rxId: 0x7e8 });
    await bus.send({ id: 0x7e8, extended: false, data: Uint8Array.of(0x02, 0x41, 0x0d) });
    await expect(ch.receive({ timeoutMs: 10 })).resolves.toEqual(Uint8Array.of(0x41, 0x0d));
  });
});
