// Web build of ./RouteSketch.tsx (inline SVG instead of react-native-skia).
// A trip's path drawn without map tiles, network or an API key (react-native-skia): the line scaled into a
// box, north up, start and end marked. A real map is an owner decision (OWNER-ACTIONS §5 "P3-07"); until
// then this sketch and the "open in maps" links of the start and end points are what the app shows.

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import type { Position } from "../api/schemas";
import { downsample, sketchPoints } from "../telematics/history";
import { useTheme } from "../theme/useTheme";

const HEIGHT = 140;
const PAD = 10;
/** Points drawn per trip; a long trip is thinned so drawing stays quick. */
const MAX_DRAWN = 300;

export function RouteSketch({ path }: { path: readonly Position[] }) {
  const { t } = useTranslation();
  const theme = useTheme();
  const [width, setWidth] = useState(0);

  const drawn = useMemo(() => {
    if (width === 0) return null;
    const pts = sketchPoints(downsample(path, MAX_DRAWN), width - 2 * PAD, HEIGHT - 2 * PAD).map((p) => ({
      x: p.x + PAD,
      y: p.y + PAD,
    }));
    const line = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
    return { line, start: pts[0] ?? null, end: pts.at(-1) ?? null };
  }, [path, width]);

  return (
    <View
      accessible
      accessibilityLabel={t("history.sketchA11y")}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{
        height: HEIGHT,
        borderRadius: theme.radius.sm,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.background,
        overflow: "hidden",
      }}
    >
      {drawn && (
        <svg width={width} height={HEIGHT} aria-hidden="true">
          <path d={drawn.line} fill="none" stroke={theme.colors.primary} strokeWidth={3} />
          {drawn.start && (
            <circle cx={drawn.start.x} cy={drawn.start.y} r={5} fill={theme.colors.textMuted} />
          )}
          {drawn.end && (
            <circle cx={drawn.end.x} cy={drawn.end.y} r={6} fill={theme.colors.severityCritical} />
          )}
        </svg>
      )}
    </View>
  );
}
