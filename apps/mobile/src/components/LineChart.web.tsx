// Web build of ./LineChart.tsx: the same chart drawn as inline SVG (react-native-skia needs a
// CanvasKit WebAssembly download on the web, which would slow the first load of the PWA).
import { useMemo, useState } from "react";
import { View } from "react-native";
import type { Series } from "../live/live-store";
import { useTheme } from "../theme/useTheme";
import { Label } from "./ui";

const HEIGHT = 120;

export function LineChart({ title, series }: { title: string; series: Series }) {
  const t = useTheme();
  const [width, setWidth] = useState(0);
  const { d, min, max, last } = useMemo(() => {
    const n = series.v.length;
    if (n === 0 || width === 0) return { d: "", min: 0, max: 0, last: null };
    const lo = Math.min(...series.v);
    const hi = Math.max(...series.v);
    const span = hi - lo || 1;
    const t0 = series.t[0] ?? 0;
    const tSpan = (series.t[n - 1] ?? t0) - t0 || 1;
    const parts = series.v.map((v, i) => {
      const x = (((series.t[i] ?? t0) - t0) / tSpan) * width;
      const y = HEIGHT - ((v - lo) / span) * (HEIGHT - 8) - 4;
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    });
    return { d: parts.join(" "), min: lo, max: hi, last: series.v[n - 1] ?? null };
  }, [series, width]);

  const fmt = (v: number) => `${Math.round(v * 100) / 100}`;
  return (
    <View style={{ gap: 4 }}>
      <Label variant="caption">
        {title}: {last === null ? "—" : `${fmt(last)} ${series.unit}`}
      </Label>
      <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ height: HEIGHT }}>
        {width > 0 && (
          <svg width={width} height={HEIGHT} aria-hidden="true">
            <path d={d} fill="none" stroke={t.colors.primary} strokeWidth={2} />
          </svg>
        )}
      </View>
      <Label variant="caption" muted>
        min {fmt(min)} · max {fmt(max)}
      </Label>
    </View>
  );
}
