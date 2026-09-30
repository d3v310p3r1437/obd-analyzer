// Sans-I/O ISO-TP sender and receiver. Callers pass the current time (ms) explicitly, which keeps
// these deterministic and testable; IsoTpChannel wires them to a CAN bus and real timers.

import { decodePci } from "./pci.js";
import {
  FlowStatus,
  MAX_PAYLOAD,
  encodeFlowControl,
  msToStMin,
  segment,
  stMinToMs,
  type IsoTpErrorCode,
} from "./frames.js";

export interface IsoTpTimings {
  /** Sender: max wait for a flow control frame (N_Bs), default 1000 ms. */
  nBsMs?: number;
  /** Receiver: max wait for the next consecutive frame (N_Cr), default 1000 ms. */
  nCrMs?: number;
  /** Sender: max consecutive FC(WAIT) frames accepted (N_WFTmax), default 10. */
  maxWaitFrames?: number;
}

const DEFAULTS = { nBsMs: 1000, nCrMs: 1000, maxWaitFrames: 10 };

export type ReceiverEvent =
  | { type: "message"; payload: Uint8Array }
  | { type: "send"; frame: Uint8Array }
  | { type: "error"; code: IsoTpErrorCode };

export interface ReceiverOptions {
  /** Block size we advertise (0 = send everything without further FC). */
  blockSize?: number;
  /** Minimum separation time we ask for, in ms. */
  stMin?: number;
  maxLength?: number;
  padding?: number;
  timings?: IsoTpTimings;
}

interface Reception {
  length: number;
  data: number[];
  nextSn: number;
  inBlock: number;
  deadline: number;
}

export class IsoTpReceiver {
  private rx: Reception | undefined;
  private readonly blockSize: number;
  private readonly stMinRaw: number;
  private readonly maxLength: number;
  private readonly padding: number | undefined;
  private readonly nCrMs: number;

  constructor(options: ReceiverOptions = {}) {
    this.blockSize = options.blockSize ?? 0;
    this.stMinRaw = msToStMin(options.stMin ?? 0);
    this.maxLength = options.maxLength ?? MAX_PAYLOAD;
    this.padding = options.padding;
    this.nCrMs = options.timings?.nCrMs ?? DEFAULTS.nCrMs;
  }

  get busy(): boolean {
    return this.rx !== undefined;
  }

  /** Deadline (ms) for the next consecutive frame, when a reception is in progress. */
  get deadline(): number | undefined {
    return this.rx?.deadline;
  }

  private fc(status: FlowStatus): ReceiverEvent {
    return {
      type: "send",
      frame: encodeFlowControl({ status, blockSize: this.blockSize, stMin: this.stMinRaw }, this.padding),
    };
  }

  onFrame(frame: Uint8Array, nowMs: number): ReceiverEvent[] {
    const pci = decodePci(frame);
    if (!pci) return [{ type: "error", code: "INVALID_FRAME" }];
    switch (pci.type) {
      case "single":
        // A single frame during a reception aborts it (ISO 15765-2: unexpected SF -> new message).
        this.rx = undefined;
        return [{ type: "message", payload: pci.data }];
      case "first":
        if (pci.length > this.maxLength) {
          this.rx = undefined;
          return [this.fc(FlowStatus.Overflow), { type: "error", code: "OVERFLOW" }];
        }
        this.rx = {
          length: pci.length,
          data: Array.from(pci.data),
          nextSn: 1,
          inBlock: 0,
          deadline: nowMs + this.nCrMs,
        };
        return [this.fc(FlowStatus.ContinueToSend)];
      case "consecutive": {
        const rx = this.rx;
        if (!rx) return []; // stray CF: ignore
        if (pci.sequence !== rx.nextSn) {
          this.rx = undefined;
          return [{ type: "error", code: "UNEXPECTED_SN" }];
        }
        rx.data.push(...pci.data);
        rx.nextSn = (rx.nextSn + 1) & 0x0f;
        rx.deadline = nowMs + this.nCrMs;
        if (rx.data.length >= rx.length) {
          this.rx = undefined;
          return [{ type: "message", payload: Uint8Array.from(rx.data.slice(0, rx.length)) }];
        }
        rx.inBlock++;
        if (this.blockSize > 0 && rx.inBlock === this.blockSize) {
          rx.inBlock = 0;
          return [this.fc(FlowStatus.ContinueToSend)];
        }
        return [];
      }
      case "flow-control":
        return []; // belongs to our sender, not the receiver
    }
  }

  poll(nowMs: number): ReceiverEvent[] {
    if (this.rx && nowMs >= this.rx.deadline) {
      this.rx = undefined;
      return [{ type: "error", code: "TIMEOUT_CR" }];
    }
    return [];
  }
}

export type SenderResult =
  | { type: "send"; frames: Uint8Array[]; stMinMs: number }
  | { type: "wait" }
  | { type: "ignored" }
  | { type: "error"; code: IsoTpErrorCode };

export interface SenderOptions {
  padding?: number;
  timings?: IsoTpTimings;
}

export type SenderState = "idle" | "wait-fc" | "done" | "error";

export class IsoTpSender {
  private readonly frames: Uint8Array[];
  private next = 1;
  private waits = 0;
  private deadline = 0;
  private stateValue: SenderState = "idle";
  private readonly nBsMs: number;
  private readonly maxWaitFrames: number;

  constructor(payload: Uint8Array, options: SenderOptions = {}) {
    this.frames = segment(payload, options.padding === undefined ? {} : { padding: options.padding });
    this.nBsMs = options.timings?.nBsMs ?? DEFAULTS.nBsMs;
    this.maxWaitFrames = options.timings?.maxWaitFrames ?? DEFAULTS.maxWaitFrames;
  }

  get state(): SenderState {
    return this.stateValue;
  }

  /** Deadline (ms) for the next flow control frame while in `wait-fc`. */
  get fcDeadline(): number | undefined {
    return this.stateValue === "wait-fc" ? this.deadline : undefined;
  }

  get isMultiFrame(): boolean {
    return this.frames.length > 1;
  }

  /** Returns the frame(s) to transmit now: the single frame, or the first frame. */
  start(nowMs: number): Uint8Array[] {
    if (this.stateValue !== "idle") throw new Error("sender already started");
    if (this.frames.length === 1) {
      this.stateValue = "done";
      return [this.frames[0] as Uint8Array];
    }
    this.stateValue = "wait-fc";
    this.deadline = nowMs + this.nBsMs;
    return [this.frames[0] as Uint8Array];
  }

  onFlowControl(frame: Uint8Array, nowMs: number): SenderResult {
    if (this.stateValue !== "wait-fc") return { type: "ignored" };
    const pci = decodePci(frame);
    if (!pci || pci.type !== "flow-control") return this.fail("INVALID_FC");
    if (pci.status === FlowStatus.Wait) {
      if (++this.waits > this.maxWaitFrames) return this.fail("WFT_OVERRUN");
      this.deadline = nowMs + this.nBsMs;
      return { type: "wait" };
    }
    if (pci.status === FlowStatus.Overflow) return this.fail("OVERFLOW");
    if (pci.status !== FlowStatus.ContinueToSend) return this.fail("INVALID_FC");
    this.waits = 0;
    const remaining = this.frames.length - this.next;
    const count = pci.blockSize === 0 ? remaining : Math.min(pci.blockSize, remaining);
    const out = this.frames.slice(this.next, this.next + count);
    this.next += count;
    if (this.next >= this.frames.length) {
      this.stateValue = "done";
    } else {
      this.deadline = nowMs + this.nBsMs;
    }
    return { type: "send", frames: out, stMinMs: stMinToMs(pci.stMin) };
  }

  poll(nowMs: number): SenderResult | undefined {
    if (this.stateValue === "wait-fc" && nowMs >= this.deadline) return this.fail("TIMEOUT_BS");
    return undefined;
  }

  private fail(code: IsoTpErrorCode): SenderResult {
    this.stateValue = "error";
    return { type: "error", code };
  }
}
