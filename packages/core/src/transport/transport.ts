import type { AbortSignalLike } from "../util/env.js";

export interface ReadOptions {
  /** Reject with `TransportTimeoutError` if nothing arrives within this many ms. */
  timeoutMs?: number;
  signal?: AbortSignalLike;
}

export interface OpenOptions {
  timeoutMs?: number;
  signal?: AbortSignalLike;
}

/**
 * Byte-stream connection to an adapter (BLE GATT, TCP, serial...).
 *
 * `read` returns the next available chunk of bytes, however the underlying link delivered them;
 * framing (e.g. the ELM327 `>` prompt) is handled above, see `BufferedReader`.
 * At most one `read` may be pending at a time.
 */
export interface Transport {
  readonly isOpen: boolean;
  open(options?: OpenOptions): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  read(options?: ReadOptions): Promise<Uint8Array>;
  /** Idempotent. Pending and later reads reject with `TransportClosedError`. */
  close(): Promise<void>;
}
