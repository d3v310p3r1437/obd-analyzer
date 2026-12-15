// Signal decoding for profile `decode` rules. Pure functions over Uint8Array (React Native safe).

import { evaluateFormula, formulaBytesNeeded, parseFormula } from "./formula.js";
import type { Signal, SignalDecode } from "./schema.js";

export type DecodedValue =
  | { kind: "scalar"; value: number; unit?: string }
  | { kind: "array"; values: number[]; unit?: string };

function need(payload: Uint8Array, end: number, what: string): void {
  if (payload.length < end) {
    throw new RangeError(`${what}: payload has ${payload.length} bytes, need ${end}`);
  }
}

function byteAt(payload: Uint8Array, i: number): number {
  const b = payload[i];
  if (b === undefined) throw new RangeError(`no byte at offset ${i}`);
  return b;
}

function u16be(payload: Uint8Array, i: number): number {
  return (byteAt(payload, i) << 8) | byteAt(payload, i + 1);
}

function linear(raw: number, d: { scale?: number | undefined; bias?: number | undefined }): number {
  return raw * (d.scale ?? 1) + (d.bias ?? 0);
}

function withUnit<T extends DecodedValue>(value: T, unit: string | undefined): T {
  return unit === undefined ? value : { ...value, unit };
}

/**
 * Decodes one value from `payload`, the full positive response of the signal's request (response
 * SID and echoed identifier included — offsets count from the first response byte).
 * Throws `RangeError` when the payload is too short or a formula result is not finite.
 */
export function decodeValue(decode: SignalDecode, payload: Uint8Array): DecodedValue {
  const at = `${decode.type}@${decode.offset}`;
  switch (decode.type) {
    case "u8":
      need(payload, decode.offset + 1, at);
      return withUnit({ kind: "scalar", value: linear(byteAt(payload, decode.offset), decode) }, decode.unit);
    case "u16be":
      need(payload, decode.offset + 2, at);
      return withUnit({ kind: "scalar", value: linear(u16be(payload, decode.offset), decode) }, decode.unit);
    case "s16be": {
      need(payload, decode.offset + 2, at);
      const raw = u16be(payload, decode.offset);
      const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
      return withUnit({ kind: "scalar", value: linear(signed, decode) }, decode.unit);
    }
    case "u32be": {
      need(payload, decode.offset + 4, at);
      const raw = u16be(payload, decode.offset) * 0x10000 + u16be(payload, decode.offset + 2);
      return withUnit({ kind: "scalar", value: linear(raw, decode) }, decode.unit);
    }
    case "bits": {
      const length = decode.length ?? 1;
      if (decode.bit + length > 8) throw new RangeError(`${at}: bit + length must be ≤ 8`);
      need(payload, decode.offset + 1, at);
      const value = (byteAt(payload, decode.offset) >> decode.bit) & ((1 << length) - 1);
      return withUnit({ kind: "scalar", value }, decode.unit);
    }
    case "array_u16be": {
      need(payload, decode.offset + decode.count * 2, at);
      const values: number[] = [];
      for (let k = 0; k < decode.count; k++)
        values.push(linear(u16be(payload, decode.offset + k * 2), decode));
      return withUnit({ kind: "array", values }, decode.unit);
    }
    case "formula": {
      const ast = parseFormula(decode.expr);
      need(payload, decode.offset + formulaBytesNeeded(ast), at);
      const value = evaluateFormula(ast, payload.subarray(decode.offset, decode.offset + 4));
      return withUnit({ kind: "scalar", value }, decode.unit);
    }
  }
}

/** Decodes a profile signal from its positive response. Reads may use unverified signals. */
export function decodeSignal(signal: Pick<Signal, "decode">, payload: Uint8Array): DecodedValue {
  return decodeValue(signal.decode, payload);
}
