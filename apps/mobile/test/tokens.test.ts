import { describe, expect, it } from "vitest";
import { colors, contrastRatio, severityColor, spacing } from "../src/theme/tokens";

describe("design tokens", () => {
  it("light and dark palettes define the same tokens", () => {
    expect(Object.keys(colors.dark).sort()).toEqual(Object.keys(colors.light).sort());
  });

  it("text meets WCAG AA contrast on background in both themes", () => {
    for (const scheme of ["light", "dark"] as const) {
      const c = colors[scheme];
      expect(contrastRatio(c.text, c.background), scheme).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(c.textMuted, c.background), scheme).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("QR codes are dark on light in both themes", () => {
    for (const scheme of ["light", "dark"] as const) {
      expect(contrastRatio(colors[scheme].qrDark, colors[scheme].qrLight)).toBeCloseTo(21, 5);
    }
  });

  it("maps DTC severity 0..3 to distinct colors", () => {
    const s = [0, 1, 2, 3].map((n) => severityColor(n, "light"));
    expect(new Set(s).size).toBe(4);
    expect(() => severityColor(4, "light")).toThrow(RangeError);
  });

  it("spacing scale is increasing", () => {
    const v = Object.values(spacing);
    expect(v).toEqual([...v].sort((a, b) => a - b));
  });

  it("contrastRatio is correct for black on white", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
  });
});
