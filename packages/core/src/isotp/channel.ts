import { TransportAbortError } from "../transport/errors.js";
import { clearTimer, now, setTimer, type AbortSignalLike, type TimerHandle } from "../util/env.js";
import { IsoTpError } from "./frames.js";
import { IsoTpReceiver, IsoTpSender, type IsoTpTimings, type ReceiverEvent } from "./state-machines.js";

export interface CanFrame {
  id: number;
  /** 29-bit identifier. */
  extended: boolean;
  data: Uint8Array;
}

/** Raw CAN access (native T2 device, USB-CAN, SocketCAN bridge...). Not needed with ELM adapters. */
export interface CanBus {
  send(frame: CanFrame): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribe(listener: (frame: CanFrame) => void): () => void;
}

export const OBD_FUNCTIONAL_ID_11 = 0x7df;
export const OBD_FUNCTIONAL_ID_29 = 0x18db33f1;

/** ISO 15765-4 11-bit physical ids: ECU n (0..7) listens on 0x7E0+n and answers on 0x7E8+n. */
export function obdPhysicalIds11(ecuIndex: number): { txId: number; rxId: number } {
  return { txId: 0x7e0 + ecuIndex, rxId: 0x7e8 + ecuIndex };
}

/** ISO 15765-4 29-bit normal fixed addressing; tester address 0xF1. */
export function obdPhysicalIds29(ecuAddress: number): { txId: number; rxId: number } {
  return { txId: (0x18da00f1 | (ecuAddress << 8)) >>> 0, rxId: (0x18daf100 | ecuAddress) >>> 0 };
}

export interface IsoTpChannelOptions {
  txId: number;
  rxId: number;
  extended?: boolean;
  /** Pad frames to 8 bytes (default 0xAA, as most OBD testers do). null = no padding. */
  padding?: number | null;
  /** Block size / STmin we ask the peer to use when it sends to us. */
  blockSize?: number;
  stMinMs?: number;
  timings?: IsoTpTimings;
}

export interface ReceiveOptions {
  timeoutMs?: number;
  signal?: AbortSignalLike;
}

interface Waiter {
  resolve(payload: Uint8Array): void;
  reject(err: Error): void;
}

interface ActiveSend {
  sender: IsoTpSender;
  resolve(): void;
  reject(err: Error): void;
  timer?: TimerHandle;
  sending: boolean;
  /** FC that arrived while the previous block was still being transmitted. */
  pendingFc?: Uint8Array;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimer(resolve, ms));
}

/**
 * One ISO-TP connection (normal addressing) on a CAN bus. Receives continuously; messages that
 * arrive before `receive()` is called are queued.
 */
export class IsoTpChannel {
  private readonly receiver: IsoTpReceiver;
  private readonly unsubscribe: () => void;
  private readonly padding: number | undefined;
  private readonly extended: boolean;
  private readonly messages: Uint8Array[] = [];
  private waiter: Waiter | undefined;
  private active: ActiveSend | undefined;
  private rxTimer: TimerHandle | undefined;
  private closed = false;

  constructor(
    private readonly bus: CanBus,
    private readonly options: IsoTpChannelOptions,
  ) {
    this.extended = options.extended ?? false;
    this.padding = options.padding === null ? undefined : (options.padding ?? 0xaa);
    this.receiver = new IsoTpReceiver({
      blockSize: options.blockSize ?? 0,
      stMin: options.stMinMs ?? 0,
      ...(this.padding !== undefined && { padding: this.padding }),
      ...(options.timings && { timings: options.timings }),
    });
    this.unsubscribe = bus.subscribe((f) => this.onFrame(f));
  }

  private get isFunctional(): boolean {
    return this.options.txId === OBD_FUNCTIONAL_ID_11 || this.options.txId === OBD_FUNCTIONAL_ID_29;
  }

  async send(payload: Uint8Array): Promise<void> {
    if (this.closed) throw new IsoTpError("CLOSED");
    if (this.active) throw new IsoTpError("BUSY", "a send is already in progress");
    const sender = new IsoTpSender(payload, {
      ...(this.padding !== undefined && { padding: this.padding }),
      ...(this.options.timings && { timings: this.options.timings }),
    });
    if (sender.isMultiFrame && this.isFunctional) {
      throw new IsoTpError("FUNCTIONAL_MULTIFRAME", "functional requests must fit in a single frame");
    }
    const first = sender.start(now());
    if (sender.state === "done") {
      await this.transmit(first[0] as Uint8Array);
      return;
    }
    const done = new Promise<void>((resolve, reject) => {
      this.active = { sender, resolve, reject, sending: false };
    });
    await this.transmit(first[0] as Uint8Array);
    this.armFcTimer();
    return done;
  }

  receive(options: ReceiveOptions = {}): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new IsoTpError("CLOSED"));
    const queued = this.messages.shift();
    if (queued) return Promise.resolve(queued);
    if (this.waiter) return Promise.reject(new IsoTpError("BUSY", "concurrent receive"));
    const { signal, timeoutMs } = options;
    if (signal?.aborted) return Promise.reject(new TransportAbortError(signal.reason));
    return new Promise<Uint8Array>((resolve, reject) => {
      let timer: TimerHandle | undefined;
      const onAbort = (): void => finish(() => reject(new TransportAbortError(signal?.reason)));
      const finish = (fn: () => void): void => {
        if (this.waiter !== waiter) return;
        this.waiter = undefined;
        if (timer !== undefined) clearTimer(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const waiter: Waiter = {
        resolve: (p) => finish(() => resolve(p)),
        reject: (e) => finish(() => reject(e)),
      };
      this.waiter = waiter;
      if (timeoutMs !== undefined) {
        timer = setTimer(() => waiter.reject(new IsoTpError("TIMEOUT", "no message received")), timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    if (this.rxTimer !== undefined) clearTimer(this.rxTimer);
    this.waiter?.reject(new IsoTpError("CLOSED"));
    if (this.active) this.failSend(new IsoTpError("CLOSED"));
  }

  // -- internals ----------------------------------------------------------------------------

  private transmit(data: Uint8Array): Promise<void> {
    return this.bus.send({ id: this.options.txId, extended: this.extended, data });
  }

  private onFrame(frame: CanFrame): void {
    if (this.closed || frame.id !== this.options.rxId || frame.extended !== this.extended) return;
    const type = (frame.data[0] ?? 0) >> 4;
    if (type === 3) {
      this.onFlowControl(frame.data);
      return;
    }
    this.handleReceiverEvents(this.receiver.onFrame(frame.data, now()));
  }

  private handleReceiverEvents(events: ReceiverEvent[]): void {
    for (const e of events) {
      if (e.type === "send") void this.transmit(e.frame);
      else if (e.type === "message") this.deliver(e.payload);
      else this.waiter?.reject(new IsoTpError(e.code));
    }
    if (this.rxTimer !== undefined) clearTimer(this.rxTimer);
    this.rxTimer = undefined;
    const deadline = this.receiver.deadline;
    if (deadline !== undefined) {
      this.rxTimer = setTimer(
        () => this.handleReceiverEvents(this.receiver.poll(now())),
        Math.max(0, deadline - now()),
      );
    }
  }

  private deliver(payload: Uint8Array): void {
    if (this.waiter) this.waiter.resolve(payload);
    else this.messages.push(payload);
  }

  private armFcTimer(): void {
    const a = this.active;
    if (!a) return;
    if (a.timer !== undefined) clearTimer(a.timer);
    const deadline = a.sender.fcDeadline;
    if (deadline === undefined) return;
    a.timer = setTimer(
      () => {
        const r = a.sender.poll(now());
        if (r?.type === "error") this.failSend(new IsoTpError(r.code));
      },
      Math.max(0, deadline - now()),
    );
  }

  private onFlowControl(data: Uint8Array): void {
    const a = this.active;
    if (!a) return;
    if (a.sending) {
      // The peer can answer the last CF of a block before our send loop has finished.
      a.pendingFc = data;
      return;
    }
    const r = a.sender.onFlowControl(data, now());
    if (r.type === "error") {
      this.failSend(new IsoTpError(r.code));
    } else if (r.type === "wait") {
      this.armFcTimer();
    } else if (r.type === "send") {
      if (a.timer !== undefined) clearTimer(a.timer);
      a.sending = true;
      void this.sendBlock(a, r.frames, r.stMinMs);
    }
  }

  private async sendBlock(a: ActiveSend, frames: Uint8Array[], stMinMs: number): Promise<void> {
    try {
      for (let i = 0; i < frames.length; i++) {
        if (i > 0 && stMinMs > 0) await sleep(stMinMs);
        if (this.active !== a) return;
        await this.transmit(frames[i] as Uint8Array);
      }
    } catch (e) {
      this.failSend(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    a.sending = false;
    if (a.sender.state === "done") {
      this.active = undefined;
      a.resolve();
      return;
    }
    this.armFcTimer();
    const fc = a.pendingFc;
    if (fc) {
      delete a.pendingFc;
      this.onFlowControl(fc);
    }
  }

  private failSend(err: Error): void {
    const a = this.active;
    if (!a) return;
    this.active = undefined;
    if (a.timer !== undefined) clearTimer(a.timer);
    a.reject(err);
  }
}

/** In-memory CAN bus for tests: every frame is delivered (asynchronously) to all subscribers. */
export class MemoryCanBus implements CanBus {
  readonly log: CanFrame[] = [];
  private readonly listeners = new Set<(frame: CanFrame) => void>();

  async send(frame: CanFrame): Promise<void> {
    const copy = { ...frame, data: frame.data.slice() };
    this.log.push(copy);
    await Promise.resolve();
    for (const l of [...this.listeners]) l(copy);
  }

  subscribe(listener: (frame: CanFrame) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
