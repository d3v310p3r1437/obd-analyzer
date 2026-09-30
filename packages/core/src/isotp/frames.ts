// ISO 15765-2 frame encoding for classic CAN (CAN_DL = 8). CAN FD framing is not supported yet.

export const CAN_DL = 8;
export const MAX_PAYLOAD = 0xfff;

export const FlowStatus = { ContinueToSend: 0, Wait: 1, Overflow: 2 } as const;
export type FlowStatus = (typeof FlowStatus)[keyof typeof FlowStatus];

export type IsoTpErrorCode =
  | "TIMEOUT"
  | "TIMEOUT_BS"
  | "TIMEOUT_CR"
  | "UNEXPECTED_SN"
  | "OVERFLOW"
  | "WFT_OVERRUN"
  | "INVALID_FC"
  | "INVALID_FRAME"
  | "INVALID_LENGTH"
  | "FUNCTIONAL_MULTIFRAME"
  | "BUSY"
  | "CLOSED";

export class IsoTpError extends Error {
  constructor(
    readonly code: IsoTpErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "IsoTpError";
  }
}

export interface PaddingOptions {
  /** Pad every frame to 8 bytes with this value (commonly 0xAA or 0x55). Undefined = no padding. */
  padding?: number;
}

function pad(frame: Uint8Array, padding: number | undefined): Uint8Array {
  if (padding === undefined || frame.length >= CAN_DL) return frame;
  const out = new Uint8Array(CAN_DL).fill(padding);
  out.set(frame);
  return out;
}

/** Splits a payload into a single frame, or a first frame followed by consecutive frames. */
export function segment(payload: Uint8Array, options: PaddingOptions = {}): Uint8Array[] {
  const n = payload.length;
  if (n === 0 || n > MAX_PAYLOAD)
    throw new IsoTpError("INVALID_LENGTH", `payload length ${n} not in 1..${MAX_PAYLOAD}`);
  if (n <= 7) {
    const sf = new Uint8Array(1 + n);
    sf[0] = n;
    sf.set(payload, 1);
    return [pad(sf, options.padding)];
  }
  const frames: Uint8Array[] = [];
  const ff = new Uint8Array(CAN_DL);
  ff[0] = 0x10 | (n >> 8);
  ff[1] = n & 0xff;
  ff.set(payload.subarray(0, 6), 2);
  frames.push(ff);
  let sn = 1;
  for (let i = 6; i < n; i += 7) {
    const chunk = payload.subarray(i, i + 7);
    const cf = new Uint8Array(1 + chunk.length);
    cf[0] = 0x20 | sn;
    cf.set(chunk, 1);
    frames.push(pad(cf, options.padding));
    sn = (sn + 1) & 0x0f;
  }
  return frames;
}

export interface FlowControl {
  status: FlowStatus;
  blockSize: number;
  /** Raw STmin byte (see stMinToMs). */
  stMin: number;
}

export function encodeFlowControl(fc: FlowControl, padding?: number): Uint8Array {
  return pad(Uint8Array.of(0x30 | fc.status, fc.blockSize & 0xff, fc.stMin & 0xff), padding);
}

/** STmin byte -> milliseconds. Reserved values are treated as the maximum (127 ms), per ISO 15765-2. */
export function stMinToMs(raw: number): number {
  if (raw >= 0 && raw <= 0x7f) return raw;
  if (raw >= 0xf1 && raw <= 0xf9) return (raw - 0xf0) / 10;
  return 0x7f;
}

/** Milliseconds -> STmin byte (rounded up so the peer never goes faster than asked). */
export function msToStMin(ms: number): number {
  if (ms <= 0) return 0;
  if (ms < 1) return 0xf0 + Math.min(9, Math.max(1, Math.ceil(ms * 10)));
  return Math.min(0x7f, Math.ceil(ms));
}
