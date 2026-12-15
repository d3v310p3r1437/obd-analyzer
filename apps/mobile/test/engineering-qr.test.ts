import { describe, expect, it } from "vitest";
import { qrMatrix } from "../src/engineering/qr-matrix";
import { MAX_SHARE_CHARS } from "../src/engineering/share-payload";

const at = (m: { size: number; dark: boolean[] }, row: number, col: number) => m.dark[row * m.size + col];

describe("qrMatrix", () => {
  it("encodes a short payload as a version 1–2 symbol with finder patterns", () => {
    const m = qrMatrix("obda1:eyJ0cyI6MX0");
    expect([21, 25]).toContain(m.size);
    expect(m.dark).toHaveLength(m.size * m.size);
    for (const [r, c] of [
      [0, 0],
      [0, m.size - 1],
      [m.size - 1, 0],
    ] as const) {
      expect(at(m, r, c)).toBe(true);
    }
    // Separator next to the top-left finder pattern is light.
    expect(at(m, 7, 0)).toBe(false);
    expect(at(m, 0, 7)).toBe(false);
  });

  it("fits the largest share payload in version 19 (93 modules) or smaller", () => {
    const m = qrMatrix(`obda1:${"A".repeat(MAX_SHARE_CHARS - 6)}`);
    expect(m.size).toBeLessThanOrEqual(93);
  });

  it("rejects non-ASCII text", () => {
    expect(() => qrMatrix("Монгол")).toThrow(RangeError);
  });
});
