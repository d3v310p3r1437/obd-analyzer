// QR code modules for the share payload. qrcode-generator is a small pure-JS encoder (MIT, no
// dependencies); the app draws the modules with react-native-skia, so no new native module.

import qrcode from "qrcode-generator";

export interface QrMatrix {
  size: number;
  /** Row-major; true = dark module. */
  dark: boolean[];
}

/** Byte-mode QR code with error correction M (readable from a phone screen with some glare). */
export function qrMatrix(text: string): QrMatrix {
  if (!/^[\x20-\x7e]*$/.test(text)) throw new RangeError("QR text must be printable ASCII");
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const size = qr.getModuleCount();
  const dark: boolean[] = [];
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) dark.push(qr.isDark(row, col));
  return { size, dark };
}
