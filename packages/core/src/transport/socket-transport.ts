import { ChunkQueue } from "./chunk-queue.js";
import { TransportAbortError, TransportClosedError, TransportError } from "./errors.js";
import type { OpenOptions, ReadOptions, Transport } from "./transport.js";

// Generic TCP-style stream transport. Platform code supplies a tiny SocketConnector
// (react-native-tcp-socket in the app); the queueing/closing logic lives here and is tested.

export interface SocketHandlers {
  onData(data: Uint8Array): void;
  /** Peer closed or the socket failed. */
  onClose(error?: Error): void;
}

export interface SocketConnection {
  write(data: Uint8Array): Promise<void>;
  close(): void;
}

export interface SocketConnector {
  connect(
    opts: { host: string; port: number; timeoutMs: number },
    handlers: SocketHandlers,
  ): Promise<SocketConnection>;
}

export interface SocketTransportOptions {
  host: string;
  port: number;
  connectTimeoutMs?: number;
}

function notOpenQueue(): ChunkQueue {
  const q = new ChunkQueue();
  q.fail(new TransportError("transport not open"));
  return q;
}

export class SocketTransport implements Transport {
  private queue = notOpenQueue();
  private connection: SocketConnection | null = null;

  constructor(
    private readonly connector: SocketConnector,
    readonly options: SocketTransportOptions,
  ) {}

  get isOpen(): boolean {
    return this.connection !== null;
  }

  async open(opts: OpenOptions = {}): Promise<void> {
    if (this.connection) throw new TransportError("already open");
    if (opts.signal?.aborted) throw new TransportAbortError(opts.signal.reason);
    const queue = new ChunkQueue();
    let connection: SocketConnection;
    try {
      connection = await this.connector.connect(
        {
          host: this.options.host,
          port: this.options.port,
          timeoutMs: opts.timeoutMs ?? this.options.connectTimeoutMs ?? 5000,
        },
        {
          onData: (d) => queue.push(d),
          onClose: (error) => {
            queue.fail(new TransportClosedError("socket closed", { cause: error }));
            if (this.queue === queue) this.connection = null;
          },
        },
      );
    } catch (e) {
      throw new TransportError(`connect to ${this.options.host}:${this.options.port} failed`, { cause: e });
    }
    this.queue = queue;
    this.connection = connection;
  }

  async write(data: Uint8Array): Promise<void> {
    const c = this.connection;
    if (!c) throw new TransportError("transport not open");
    await c.write(data);
  }

  read(options?: ReadOptions): Promise<Uint8Array> {
    return this.queue.read(options);
  }

  async close(): Promise<void> {
    const c = this.connection;
    if (!c) return;
    this.connection = null;
    this.queue.fail(new TransportClosedError());
    c.close();
  }
}
