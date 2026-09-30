import { concatBytes } from "../bytes/index.js";
import { clearTimer, setTimer, type TimerHandle } from "../util/env.js";
import { TransportAbortError, TransportError, TransportTimeoutError } from "./errors.js";
import type { ReadOptions } from "./transport.js";

interface PendingRead {
  resolve(data: Uint8Array): void;
  reject(err: Error): void;
  cleanup(): void;
}

/**
 * Bridges push-style input (socket `data` events, BLE notifications) to the pull-style
 * `Transport.read()` with timeout and abort support. Building block for transport implementations.
 */
export class ChunkQueue {
  private chunks: Uint8Array[] = [];
  private pending: PendingRead | undefined;
  private failure: Error | undefined;

  push(chunk: Uint8Array): void {
    if (this.failure || chunk.length === 0) return;
    const copy = chunk.slice();
    if (this.pending) {
      const p = this.pending;
      this.pending = undefined;
      p.cleanup();
      p.resolve(copy);
    } else {
      this.chunks.push(copy);
    }
  }

  /** Terminal failure (e.g. connection closed). Buffered data is still delivered first. */
  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    if (this.pending) {
      const p = this.pending;
      this.pending = undefined;
      p.cleanup();
      p.reject(error);
    }
  }

  clear(): void {
    this.chunks = [];
  }

  read(options: ReadOptions = {}): Promise<Uint8Array> {
    const { signal, timeoutMs } = options;
    if (signal?.aborted) {
      return Promise.reject(new TransportAbortError(signal.reason));
    }
    if (this.chunks.length > 0) {
      const data = concatBytes(...this.chunks);
      this.chunks = [];
      return Promise.resolve(data);
    }
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    if (this.pending) {
      return Promise.reject(new TransportError("concurrent read on transport"));
    }

    return new Promise<Uint8Array>((resolve, reject) => {
      let timer: TimerHandle | undefined;
      const onAbort = (): void => settleError(new TransportAbortError(signal?.reason));
      const cleanup = (): void => {
        if (timer !== undefined) clearTimer(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const settleError = (err: Error): void => {
        if (this.pending !== entry) return;
        this.pending = undefined;
        cleanup();
        reject(err);
      };
      const entry: PendingRead = { resolve, reject, cleanup };
      this.pending = entry;
      if (timeoutMs !== undefined) {
        timer = setTimer(() => settleError(new TransportTimeoutError()), timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
