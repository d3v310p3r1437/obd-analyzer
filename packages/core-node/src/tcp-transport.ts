import { Socket } from "node:net";
import {
  ChunkQueue,
  TransportAbortError,
  TransportClosedError,
  TransportError,
  TransportTimeoutError,
  type OpenOptions,
  type ReadOptions,
  type Transport,
} from "@obda/core";

export interface TcpTransportOptions {
  host: string;
  port: number;
  /** Default connect timeout when `open()` is called without one. */
  connectTimeoutMs?: number;
}

/**
 * TCP transport for Node (tests, CLI, Wi-Fi ELM327 adapters, the obdsim emulator).
 * Not for React Native — the app uses a BLE transport implementing the same interface.
 */
export class TcpTransport implements Transport {
  private socket: Socket | undefined;
  private queue = TcpTransport.notOpenQueue();

  private static notOpenQueue(): ChunkQueue {
    const q = new ChunkQueue();
    q.fail(new TransportError("transport not open"));
    return q;
  }

  constructor(private readonly options: TcpTransportOptions) {}

  get isOpen(): boolean {
    return this.socket !== undefined;
  }

  open(options: OpenOptions = {}): Promise<void> {
    if (this.socket) return Promise.reject(new TransportError("already open"));
    const { signal } = options;
    const timeoutMs = options.timeoutMs ?? this.options.connectTimeoutMs ?? 5000;
    if (signal?.aborted) return Promise.reject(new TransportAbortError(signal.reason));

    return new Promise<void>((resolve, reject) => {
      const socket = new Socket();
      socket.setNoDelay(true);
      const fail = (err: Error): void => {
        cleanup();
        socket.destroy();
        reject(err);
      };
      const onError = (err: Error): void =>
        fail(
          new TransportError(`connect to ${this.options.host}:${this.options.port} failed`, { cause: err }),
        );
      const onAbort = (): void => fail(new TransportAbortError(signal?.reason));
      const timer = setTimeout(() => fail(new TransportTimeoutError("connect timed out")), timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.off("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.once("error", onError);
      socket.connect(this.options.port, this.options.host, () => {
        cleanup();
        this.attach(socket);
        resolve();
      });
    });
  }

  private attach(socket: Socket): void {
    const queue = new ChunkQueue();
    this.queue = queue;
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => queue.push(new Uint8Array(chunk)));
    socket.on("error", (err) => queue.fail(new TransportClosedError("socket error", { cause: err })));
    socket.on("close", () => {
      queue.fail(new TransportClosedError());
      if (this.socket === socket) this.socket = undefined;
    });
  }

  write(data: Uint8Array): Promise<void> {
    const socket = this.socket;
    if (!socket) return Promise.reject(new TransportError("transport not open"));
    return new Promise<void>((resolve, reject) => {
      socket.write(data, (err) => {
        if (err) reject(new TransportError("write failed", { cause: err }));
        else resolve();
      });
    });
  }

  read(options?: ReadOptions): Promise<Uint8Array> {
    return this.queue.read(options);
  }

  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    this.socket = undefined;
    this.queue.fail(new TransportClosedError());
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.destroy();
    });
  }
}
