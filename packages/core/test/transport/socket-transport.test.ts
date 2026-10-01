import { describe, expect, it } from "vitest";
import {
  SocketTransport,
  TransportAbortError,
  TransportClosedError,
  TransportError,
  type SocketConnection,
  type SocketConnector,
  type SocketHandlers,
} from "../../src/transport/index.js";

class FakeSocket implements SocketConnector {
  handlers: SocketHandlers | undefined;
  written: Uint8Array[] = [];
  closed = false;
  fail = false;
  lastOpts: { host: string; port: number; timeoutMs: number } | undefined;

  async connect(
    opts: { host: string; port: number; timeoutMs: number },
    handlers: SocketHandlers,
  ): Promise<SocketConnection> {
    this.lastOpts = opts;
    if (this.fail) throw new Error("ECONNREFUSED");
    this.handlers = handlers;
    return {
      write: async (d) => {
        this.written.push(d.slice());
      },
      close: () => {
        this.closed = true;
      },
    };
  }
}

describe("SocketTransport", () => {
  it("connects, writes and reads", async () => {
    const s = new FakeSocket();
    const t = new SocketTransport(s, { host: "10.0.2.2", port: 35000 });
    await t.open({ timeoutMs: 1234 });
    expect(s.lastOpts).toEqual({ host: "10.0.2.2", port: 35000, timeoutMs: 1234 });
    expect(t.isOpen).toBe(true);
    await t.write(Uint8Array.of(1, 2));
    expect(s.written).toEqual([Uint8Array.of(1, 2)]);
    s.handlers?.onData(Uint8Array.of(9));
    await expect(t.read()).resolves.toEqual(Uint8Array.of(9));
    await t.close();
    expect(s.closed).toBe(true);
    expect(t.isOpen).toBe(false);
  });

  it("peer close fails reads with TransportClosedError", async () => {
    const s = new FakeSocket();
    const t = new SocketTransport(s, { host: "h", port: 1 });
    await t.open();
    const assertion = expect(t.read()).rejects.toBeInstanceOf(TransportClosedError);
    s.handlers?.onClose(new Error("reset"));
    await assertion;
    expect(t.isOpen).toBe(false);
    await expect(t.write(Uint8Array.of(1))).rejects.toBeInstanceOf(TransportError);
  });

  it("wraps connect failures and honours abort", async () => {
    const s = new FakeSocket();
    s.fail = true;
    await expect(new SocketTransport(s, { host: "h", port: 1 }).open()).rejects.toBeInstanceOf(
      TransportError,
    );
    const ac = new AbortController();
    ac.abort();
    await expect(
      new SocketTransport(new FakeSocket(), { host: "h", port: 1 }).open({ signal: ac.signal }),
    ).rejects.toBeInstanceOf(TransportAbortError);
  });

  it("rejects double open and read before open; close is idempotent", async () => {
    const t = new SocketTransport(new FakeSocket(), { host: "h", port: 1 });
    await expect(t.read()).rejects.toBeInstanceOf(TransportError);
    await t.open();
    await expect(t.open()).rejects.toBeInstanceOf(TransportError);
    await t.close();
    await t.close();
  });
});
