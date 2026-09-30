import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChunkQueue,
  TransportAbortError,
  TransportClosedError,
  TransportError,
  TransportTimeoutError,
} from "../../src/transport/index.js";

const b = (...xs: number[]) => new Uint8Array(xs);

describe("ChunkQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns buffered data immediately, merged into one chunk", async () => {
    const q = new ChunkQueue();
    q.push(b(1, 2));
    q.push(b(3));
    await expect(q.read()).resolves.toEqual(b(1, 2, 3));
  });

  it("ignores empty chunks", async () => {
    const q = new ChunkQueue();
    q.push(b());
    const p = q.read({ timeoutMs: 10 });
    vi.advanceTimersByTime(10);
    await expect(p).rejects.toBeInstanceOf(TransportTimeoutError);
  });

  it("resolves a pending read on push", async () => {
    const q = new ChunkQueue();
    const p = q.read();
    q.push(b(9));
    await expect(p).resolves.toEqual(b(9));
  });

  it("copies pushed data so later mutation does not leak", async () => {
    const q = new ChunkQueue();
    const src = b(1);
    q.push(src);
    src[0] = 2;
    await expect(q.read()).resolves.toEqual(b(1));
  });

  it("times out", async () => {
    const q = new ChunkQueue();
    const p = q.read({ timeoutMs: 100 });
    vi.advanceTimersByTime(99);
    q.push(b()); // no-op
    vi.advanceTimersByTime(1);
    await expect(p).rejects.toBeInstanceOf(TransportTimeoutError);
    // queue is usable after a timeout
    q.push(b(5));
    await expect(q.read()).resolves.toEqual(b(5));
  });

  it("clears the timer when data arrives", async () => {
    const q = new ChunkQueue();
    const p = q.read({ timeoutMs: 100 });
    q.push(b(1));
    await expect(p).resolves.toEqual(b(1));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects when the signal aborts", async () => {
    const q = new ChunkQueue();
    const ac = new AbortController();
    const p = q.read({ signal: ac.signal, timeoutMs: 1000 });
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(TransportAbortError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects immediately for an already-aborted signal", async () => {
    const q = new ChunkQueue();
    q.push(b(1));
    const ac = new AbortController();
    ac.abort();
    await expect(q.read({ signal: ac.signal })).rejects.toBeInstanceOf(TransportAbortError);
  });

  it("removes the abort listener after completion", async () => {
    const q = new ChunkQueue();
    const ac = new AbortController();
    const p = q.read({ signal: ac.signal });
    q.push(b(1));
    await p;
    ac.abort(); // must not throw or affect anything
    q.push(b(2));
    await expect(q.read()).resolves.toEqual(b(2));
  });

  it("rejects concurrent reads", async () => {
    const q = new ChunkQueue();
    const p1 = q.read();
    await expect(q.read()).rejects.toBeInstanceOf(TransportError);
    q.push(b(1));
    await expect(p1).resolves.toEqual(b(1));
  });

  it("fail() rejects the pending read and all later reads", async () => {
    const q = new ChunkQueue();
    const p = q.read();
    q.fail(new TransportClosedError());
    await expect(p).rejects.toBeInstanceOf(TransportClosedError);
    await expect(q.read()).rejects.toBeInstanceOf(TransportClosedError);
    q.push(b(1)); // ignored after failure
    await expect(q.read()).rejects.toBeInstanceOf(TransportClosedError);
  });

  it("fail() still delivers already-buffered data first", async () => {
    const q = new ChunkQueue();
    q.push(b(7));
    q.fail(new TransportClosedError());
    await expect(q.read()).resolves.toEqual(b(7));
    await expect(q.read()).rejects.toBeInstanceOf(TransportClosedError);
  });

  it("keeps the first failure", async () => {
    const q = new ChunkQueue();
    const first = new TransportClosedError("first");
    q.fail(first);
    q.fail(new TransportClosedError("second"));
    await expect(q.read()).rejects.toBe(first);
  });

  it("clear() drops buffered data", async () => {
    const q = new ChunkQueue();
    q.push(b(1));
    q.clear();
    q.push(b(2));
    await expect(q.read()).resolves.toEqual(b(2));
  });
});
