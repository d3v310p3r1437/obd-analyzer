import { concatBytes } from "../bytes/index.js";
import { now, type AbortSignalLike } from "../util/env.js";
import { TransportError, TransportTimeoutError } from "./errors.js";
import type { Transport } from "./transport.js";

export interface ReadUntilOptions {
  /** Overall deadline for the whole call, across however many chunks arrive. */
  timeoutMs?: number;
  signal?: AbortSignalLike;
  /** Fail if this many bytes arrive without the delimiter (default 64 KiB). */
  maxBytes?: number;
}

/** Delimiter-based framing on top of a chunked `Transport`. Leftover bytes are kept for the next call. */
export class BufferedReader {
  private buffer: Uint8Array = new Uint8Array(0);

  constructor(private readonly transport: Transport) {}

  get buffered(): number {
    return this.buffer.length;
  }

  clear(): void {
    this.buffer = new Uint8Array(0);
  }

  /** Resolves with everything up to and including the first `delimiter` byte. */
  async readUntil(delimiter: number, options: ReadUntilOptions = {}): Promise<Uint8Array> {
    const { timeoutMs, signal, maxBytes = 65536 } = options;
    const deadline = timeoutMs === undefined ? undefined : now() + timeoutMs;
    for (;;) {
      const idx = this.buffer.indexOf(delimiter);
      if (idx >= 0) {
        const frame = this.buffer.slice(0, idx + 1);
        this.buffer = this.buffer.slice(idx + 1);
        return frame;
      }
      if (this.buffer.length > maxBytes) {
        throw new TransportError(`no delimiter within ${maxBytes} bytes`);
      }
      let remaining: number | undefined;
      if (deadline !== undefined) {
        remaining = deadline - now();
        if (remaining <= 0) throw new TransportTimeoutError();
      }
      const chunk = await this.transport.read({
        ...(remaining !== undefined && { timeoutMs: remaining }),
        ...(signal && { signal }),
      });
      this.buffer = concatBytes(this.buffer, chunk);
    }
  }
}
