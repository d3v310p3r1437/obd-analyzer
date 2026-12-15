// Design tokens. Components read these through useTheme(); no hard-coded colors in screens.

export type ColorScheme = "light" | "dark";

const palette = {
  light: {
    background: "#FFFFFF",
    surface: "#F3F5F8",
    border: "#D5DAE1",
    text: "#111827",
    textMuted: "#4B5563",
    primary: "#1D4ED8",
    onPrimary: "#FFFFFF",
    // DTC severity 0..3
    severityInfo: "#2563EB",
    severityLow: "#15803D",
    severityMedium: "#B45309",
    severityCritical: "#B91C1C",
    // QR codes stay dark-on-light in both themes: many scanners cannot read inverted codes.
    qrDark: "#000000",
    qrLight: "#FFFFFF",
  },
  dark: {
    background: "#0B0F14",
    surface: "#161C24",
    border: "#2A3441",
    text: "#F3F4F6",
    textMuted: "#B6BFCA",
    primary: "#60A5FA",
    onPrimary: "#0B0F14",
    severityInfo: "#60A5FA",
    severityLow: "#4ADE80",
    severityMedium: "#FBBF24",
    severityCritical: "#F87171",
    qrDark: "#000000",
    qrLight: "#FFFFFF",
  },
} as const;

export type ColorToken = keyof (typeof palette)["light"];
export const colors: Record<ColorScheme, Record<ColorToken, string>> = palette;

export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
export const radius = { sm: 6, md: 10, lg: 16 } as const;
export const typography = {
  title: { fontSize: 22, fontWeight: "700" },
  heading: { fontSize: 18, fontWeight: "600" },
  body: { fontSize: 16, fontWeight: "400" },
  caption: { fontSize: 13, fontWeight: "400" },
} as const;

const SEVERITY: ColorToken[] = ["severityInfo", "severityLow", "severityMedium", "severityCritical"];

export function severityColor(severity: number, scheme: ColorScheme): string {
  const token = SEVERITY[severity];
  if (token === undefined) throw new RangeError(`severity must be 0..3, got ${severity}`);
  return colors[scheme][token];
}

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((n >> 16) & 0xff) + 0.7152 * channel((n >> 8) & 0xff) + 0.0722 * channel(n & 0xff);
}

/** WCAG 2.x contrast ratio between two #RRGGBB colors. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
