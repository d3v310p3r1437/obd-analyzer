import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { utf8Decode, utf8Encode } from "../../src/bytes/index.js";
import {
  BufferedReader,
  MemoryTransport,
  TransportAbortError,
  TransportError,
  TransportTimeoutError,
} from "../../src/transport/index.js";

const PROMPT = 0x3e; // '>'

async function openMemory(): Promise<MemoryTransport> {
  const t = new MemoryTransport();
  await t.open();
  return t;
}

describe("BufferedReader.readUntil", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("assembles data across chunks and includes the delimiter", async () => {
    const t = await openMemory();
    const r = new BufferedReader(t);
    const p = r.readUntil(PROMPT);
    t.receive(utf8Encode("41 0C"));
    t.receive(utf8Encode(" 1A F8\r\r>"));
    expect(utf8Decode(await p)).toBe("41 0C 1A F8\r\r>");
  });

  it("keeps bytes after the delimiter for the next call", async () => {
    const t = await openMemory();
    const r = new BufferedReader(t);
    t.receive(utf8Encode("OK\r>ELM327\r>tail"));
    expect(utf8Decode(await r.readUntil(PROMPT))).toBe("OK\r>");
    expect(utf8Decode(await r.readUntil(PROMPT))).toBe("ELM327\r>");
    expect(r.buffered).toBe(4);
    r.clear();
    expect(r.buffered).toBe(0);
  });

  it("applies one overall deadline across several chunks", async () => {
    const t = await openMemory();
    const r = new BufferedReader(t);
    const assertion = expect(r.readUntil(PROMPT, { timeoutMs: 100 })).rejects.toBeInstanceOf(
      TransportTimeoutError,
    );
    vi.advanceTimersByTime(60);
    t.receive(utf8Encode("SEARCHING..."));
    await vi.advanceTimersByTimeAsync(40);
    await assertion;
    // Partial data stays buffered.
    expect(r.buffered).toBe("SEARCHING...".length);
  });

  it("rejects when more than maxBytes arrive without a delimiter", async () => {
    const t = await openMemory();
    const r = new BufferedReader(t);
    const p = r.readUntil(PROMPT, { maxBytes: 4 });
    t.receive(utf8Encode("12345"));
    await expect(p).rejects.toBeInstanceOf(TransportError);
  });

  it("propagates abort", async () => {
    const t = await openMemory();
    const r = new BufferedReader(t);
    const ac = new AbortController();
    const p = r.readUntil(PROMPT, { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(TransportAbortError);
  });

  it("times out immediately when the deadline has already passed", async () => {
    const t = await openMemory();
    const r = new BufferedReader(t);
    await expect(r.readUntil(PROMPT, { timeoutMs: 0 })).rejects.toBeInstanceOf(TransportTimeoutError);
  });
});
