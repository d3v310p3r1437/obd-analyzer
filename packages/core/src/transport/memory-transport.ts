import { ChunkQueue } from "./chunk-queue.js";
import { TransportClosedError, TransportError } from "./errors.js";
import type { ReadOptions, Transport } from "./transport.js";

export type MemoryResponder = (written: Uint8Array) => Uint8Array | undefined;

/** In-memory transport for tests: records writes, and data is injected with `receive()` or a responder. */
export class MemoryTransport implements Transport {
  readonly written: Uint8Array[] = [];
  private queue = new ChunkQueue();
  private open_ = false;

  constructor(private readonly responder?: MemoryResponder) {}

  get isOpen(): boolean {
    return this.open_;
  }

  async open(): Promise<void> {
    if (this.open_) throw new TransportError("already open");
    this.queue = new ChunkQueue();
    this.open_ = true;
  }

  async write(data: Uint8Array): Promise<void> {
    this.assertOpen();
    this.written.push(data.slice());
    const reply = this.responder?.(data);
    if (reply) this.queue.push(reply);
  }

  read(options?: ReadOptions): Promise<Uint8Array> {
    if (!this.open_) return Promise.reject(new TransportError("transport not open"));
    return this.queue.read(options);
  }

  /** Simulates bytes arriving from the adapter. */
  receive(data: Uint8Array): void {
    this.queue.push(data);
  }

  async close(): Promise<void> {
    if (!this.open_) return;
    this.open_ = false;
    this.queue.fail(new TransportClosedError());
  }

  private assertOpen(): void {
    if (!this.open_) throw new TransportError("transport not open");
  }
}
