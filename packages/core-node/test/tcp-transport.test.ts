import { once } from "node:events";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  BufferedReader,
  TransportAbortError,
  TransportClosedError,
  TransportError,
  TransportTimeoutError,
  utf8Decode,
  utf8Encode,
} from "@obda/core";
import { TcpTransport } from "../src/index.js";

let server: Server | undefined;
const sockets: Socket[] = [];

async function startServer(onConnection: (s: Socket) => void): Promise<number> {
  server = createServer((s) => {
    sockets.push(s);
    onConnection(s);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  if (server) {
    const s = server;
    server = undefined;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("TcpTransport", () => {
  it("writes and reads bytes (echo)", async () => {
    const port = await startServer((s) => s.pipe(s));
    const t = new TcpTransport({ host: "127.0.0.1", port });
    expect(t.isOpen).toBe(false);
    await t.open();
    expect(t.isOpen).toBe(true);
    await t.write(utf8Encode("ATZ\r"));
    const r = new BufferedReader(t);
    expect(utf8Decode(await r.readUntil(0x0d, { timeoutMs: 1000 }))).toBe("ATZ\r");
    await t.close();
    expect(t.isOpen).toBe(false);
  });

  it("read times out", async () => {
    const port = await startServer(() => undefined);
    const t = new TcpTransport({ host: "127.0.0.1", port });
    await t.open();
    await expect(t.read({ timeoutMs: 50 })).rejects.toBeInstanceOf(TransportTimeoutError);
    await t.close();
  });

  it("read rejects with TransportClosedError when the peer closes", async () => {
    const port = await startServer((s) => setTimeout(() => s.end(), 20));
    const t = new TcpTransport({ host: "127.0.0.1", port });
    await t.open();
    await expect(t.read({ timeoutMs: 1000 })).rejects.toBeInstanceOf(TransportClosedError);
    expect(t.isOpen).toBe(false);
    await expect(t.write(new Uint8Array([1]))).rejects.toBeInstanceOf(TransportError);
  });

  it("close() rejects a pending read and is idempotent", async () => {
    const port = await startServer(() => undefined);
    const t = new TcpTransport({ host: "127.0.0.1", port });
    await t.open();
    const assertion = expect(t.read()).rejects.toBeInstanceOf(TransportClosedError);
    await t.close();
    await assertion;
    await t.close();
  });

  it("open() fails for a refused connection", async () => {
    const port = await startServer(() => undefined);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    const t = new TcpTransport({ host: "127.0.0.1", port });
    await expect(t.open({ timeoutMs: 2000 })).rejects.toBeInstanceOf(TransportError);
    expect(t.isOpen).toBe(false);
  });

  it("open() honours timeout", async () => {
    // 10.255.255.1 is a non-routable address: SYN goes unanswered.
    const t = new TcpTransport({ host: "10.255.255.1", port: 35000 });
    await expect(t.open({ timeoutMs: 100 })).rejects.toBeInstanceOf(TransportTimeoutError);
  });

  it("open() honours abort", async () => {
    const t = new TcpTransport({ host: "10.255.255.1", port: 35000 });
    const ac = new AbortController();
    const p = t.open({ signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(TransportAbortError);
    const ac2 = new AbortController();
    ac2.abort();
    await expect(t.open({ signal: ac2.signal })).rejects.toBeInstanceOf(TransportAbortError);
  });

  it("rejects double open and use before open", async () => {
    const port = await startServer(() => undefined);
    const t = new TcpTransport({ host: "127.0.0.1", port });
    await expect(t.read()).rejects.toBeInstanceOf(TransportError);
    await expect(t.write(new Uint8Array([1]))).rejects.toBeInstanceOf(TransportError);
    await t.open();
    await expect(t.open()).rejects.toBeInstanceOf(TransportError);
    await t.close();
  });

  it("can reopen after close", async () => {
    const port = await startServer((s) => s.pipe(s));
    const t = new TcpTransport({ host: "127.0.0.1", port });
    await t.open();
    await t.close();
    await t.open();
    await t.write(new Uint8Array([0x42]));
    await expect(t.read({ timeoutMs: 1000 })).resolves.toEqual(new Uint8Array([0x42]));
    await t.close();
  });
});
