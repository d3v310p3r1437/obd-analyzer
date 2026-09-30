import { describe, expect, it } from "vitest";
import { MemoryTransport, TransportClosedError, TransportError } from "../../src/transport/index.js";

const b = (...xs: number[]) => new Uint8Array(xs);

describe("MemoryTransport", () => {
  it("requires open before use", async () => {
    const t = new MemoryTransport();
    expect(t.isOpen).toBe(false);
    await expect(t.write(b(1))).rejects.toBeInstanceOf(TransportError);
    await expect(t.read()).rejects.toBeInstanceOf(TransportError);
  });

  it("records writes and delivers received data", async () => {
    const t = new MemoryTransport();
    await t.open();
    expect(t.isOpen).toBe(true);
    await t.write(b(1, 2));
    await t.write(b(3));
    expect(t.written).toEqual([b(1, 2), b(3)]);
    t.receive(b(9));
    await expect(t.read()).resolves.toEqual(b(9));
  });

  it("invokes the responder for each write", async () => {
    const t = new MemoryTransport((data) => (data[0] === 1 ? b(0xaa) : undefined));
    await t.open();
    await t.write(b(1));
    await expect(t.read()).resolves.toEqual(b(0xaa));
    await t.write(b(2)); // no response
    await t.write(b(1));
    await expect(t.read()).resolves.toEqual(b(0xaa));
  });

  it("close rejects pending reads and can be reopened", async () => {
    const t = new MemoryTransport();
    await t.open();
    const p = t.read();
    await t.close();
    await expect(p).rejects.toBeInstanceOf(TransportClosedError);
    expect(t.isOpen).toBe(false);
    await t.close(); // idempotent
    await t.open();
    t.receive(b(1));
    await expect(t.read()).resolves.toEqual(b(1));
  });

  it("rejects double open", async () => {
    const t = new MemoryTransport();
    await t.open();
    await expect(t.open()).rejects.toBeInstanceOf(TransportError);
  });
});
