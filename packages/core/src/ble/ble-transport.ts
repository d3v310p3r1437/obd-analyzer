import { ChunkQueue } from "../transport/chunk-queue.js";
import { TransportAbortError, TransportClosedError, TransportError } from "../transport/errors.js";
import type { OpenOptions, ReadOptions, Transport } from "../transport/transport.js";
import { setTimer, type AbortSignalLike } from "../util/env.js";
import type { BleLink } from "./link.js";
import { selectGattProfile, type GattProfile } from "./profiles.js";

export interface BleTransportOptions {
  /** MTU to request on Android (default 185). The payload per write is MTU - 3. */
  mtu?: number;
  connectTimeoutMs?: number;
}

const DEFAULT_MTU = 23;

function notOpenQueue(): ChunkQueue {
  const q = new ChunkQueue();
  q.fail(new TransportError("transport not open"));
  return q;
}

/** ELM327/STN adapter over BLE GATT (notify characteristic in, write characteristic out). */
export class BleTransport implements Transport {
  private queue = notOpenQueue();
  private opened = false;
  private profileValue: GattProfile | null = null;
  private mtu = DEFAULT_MTU;
  private cleanups: (() => void)[] = [];

  constructor(
    private readonly link: BleLink,
    readonly deviceId: string,
    private readonly options: BleTransportOptions = {},
  ) {}

  get isOpen(): boolean {
    return this.opened;
  }

  get profile(): GattProfile | null {
    return this.profileValue;
  }

  async open(opts: OpenOptions = {}): Promise<void> {
    if (this.opened) throw new TransportError("already open");
    if (opts.signal?.aborted) throw new TransportAbortError(opts.signal.reason);
    await this.link.connect(this.deviceId, {
      timeoutMs: opts.timeoutMs ?? this.options.connectTimeoutMs ?? 10000,
    });
    try {
      const profile = selectGattProfile(await this.link.discover(this.deviceId));
      if (!profile)
        throw new TransportError("no serial-like GATT characteristics found (not an OBD adapter?)");
      const wanted = this.options.mtu ?? 185;
      this.mtu =
        wanted > DEFAULT_MTU && this.link.requestMtu
          ? await this.link.requestMtu(this.deviceId, wanted)
          : DEFAULT_MTU;

      const queue = new ChunkQueue();
      const fail = (cause?: unknown) => {
        if (this.queue !== queue) return;
        this.opened = false;
        queue.fail(new TransportClosedError("BLE connection lost", { cause }));
        this.teardown();
      };
      this.cleanups.push(
        this.link.subscribe(
          this.deviceId,
          profile.serviceUuid,
          profile.notifyUuid,
          (d) => queue.push(d),
          fail,
        ),
        this.link.onDisconnected(this.deviceId, () => fail()),
      );
      this.queue = queue;
      this.profileValue = profile;
      this.opened = true;
    } catch (e) {
      this.teardown();
      await this.link.disconnect(this.deviceId).catch(() => undefined);
      throw e instanceof TransportError ? e : new TransportError("BLE setup failed", { cause: e });
    }
  }

  async write(data: Uint8Array): Promise<void> {
    const profile = this.profileValue;
    if (!this.opened || !profile) throw new TransportError("transport not open");
    const chunk = Math.max(1, this.mtu - 3);
    for (let i = 0; i < data.length; i += chunk) {
      await this.link.write(
        this.deviceId,
        profile.serviceUuid,
        profile.writeUuid,
        data.subarray(i, i + chunk),
        profile.writeWithResponse,
      );
    }
  }

  read(options?: ReadOptions): Promise<Uint8Array> {
    return this.queue.read(options);
  }

  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    this.queue.fail(new TransportClosedError());
    this.teardown();
    await this.link.disconnect(this.deviceId).catch(() => undefined);
  }

  private teardown(): void {
    for (const c of this.cleanups.splice(0)) c();
  }
}

export interface RetryPolicy {
  attempts: number;
  initialMs: number;
  maxMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 4, initialMs: 500, maxMs: 4000 };

/** Delays between attempts: initial, x2, x4 ... capped at maxMs (attempts - 1 values). */
export function backoffDelays(policy: RetryPolicy): number[] {
  return Array.from({ length: Math.max(0, policy.attempts - 1) }, (_, i) =>
    Math.min(policy.maxMs, policy.initialMs * 2 ** i),
  );
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimer(resolve, ms)) : Promise.resolve();
}

/** Opens a fresh transport, retrying with backoff (adapters often fail the first BLE connect). */
export async function connectWithRetry<T extends Transport>(
  create: () => T,
  policy: RetryPolicy = DEFAULT_RETRY,
  signal?: AbortSignalLike,
): Promise<T> {
  const delays = backoffDelays(policy);
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new TransportAbortError(signal.reason);
    const t = create();
    try {
      await t.open(signal ? { signal } : {});
      return t;
    } catch (e) {
      if (attempt >= delays.length) throw e;
      await sleep(delays[attempt] as number);
    }
  }
}
