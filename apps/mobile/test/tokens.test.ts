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

  it("text fields and switch tracks stand out from the background (WCAG 1.4.11, 3:1)", () => {
    for (const scheme of ["light", "dark"] as const) {
      const c = colors[scheme];
      expect(contrastRatio(c.control, c.background), scheme).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(c.control, c.surface), scheme).toBeGreaterThanOrEqual(3);
    }
  });

  it("DTC severity colors are readable as text on background and cards", () => {
    for (const scheme of ["light", "dark"] as const) {
      const c = colors[scheme];
      for (const sev of [0, 1, 2, 3]) {
        expect(
          contrastRatio(severityColor(sev, scheme), c.background),
          `${scheme} ${sev}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(severityColor(sev, scheme), c.surface),
          `${scheme} ${sev}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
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

describe("design tokens: status colors", () => {
  it("text on tonal fills meets WCAG AA in both themes", () => {
    for (const scheme of ["light", "dark"] as const) {
      const c = colors[scheme];
      const pairs: [string, string, string][] = [
        ["primary/primarySoft", c.primary, c.primarySoft],
        ["danger/dangerSoft", c.danger, c.dangerSoft],
        ["warning/warningSoft", c.warning, c.warningSoft],
        ["success/successSoft", c.success, c.successSoft],
        ["text/infoSoft", c.text, c.infoSoft],
        ["onPrimary/primary", c.onPrimary, c.primary],
        ["textMuted/surface", c.textMuted, c.surface],
      ];
      for (const [name, fg, bg] of pairs)
        expect(contrastRatio(fg, bg), `${scheme} ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
