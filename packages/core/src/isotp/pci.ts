// ISO 15765-2 protocol control information (classic CAN, 8-byte frames).

export type Pci =
  | { type: "single"; length: number; data: Uint8Array }
  | { type: "first"; length: number; data: Uint8Array }
  | { type: "consecutive"; sequence: number; data: Uint8Array }
  | { type: "flow-control"; status: number; blockSize: number; stMin: number };

/** Decodes one CAN frame's data field. Returns undefined for anything that is not valid ISO-TP. */
export function decodePci(frame: Uint8Array): Pci | undefined {
  const b0 = frame[0];
  if (b0 === undefined) return undefined;
  switch (b0 >> 4) {
    case 0: {
      const length = b0 & 0x0f;
      if (length === 0 || length > 7 || frame.length < 1 + length) return undefined;
      return { type: "single", length, data: frame.slice(1, 1 + length) };
    }
    case 1: {
      const b1 = frame[1];
      if (b1 === undefined) return undefined;
      const length = ((b0 & 0x0f) << 8) | b1;
      if (length < 8) return undefined; // would have fit in a single frame
      return { type: "first", length, data: frame.slice(2) };
    }
    case 2:
      return { type: "consecutive", sequence: b0 & 0x0f, data: frame.slice(1) };
    case 3: {
      if (frame.length < 3) return undefined;
      return {
        type: "flow-control",
        status: b0 & 0x0f,
        blockSize: frame[1] as number,
        stMin: frame[2] as number,
      };
    }
    default:
      return undefined;
  }
}
