import { Canvas, Path, Skia } from "@shopify/react-native-skia";
import { useMemo, useState } from "react";
import { View } from "react-native";
import type { Series } from "../live/live-store";
import { useTheme } from "../theme/useTheme";
import { Label } from "./ui";

const HEIGHT = 120;

/** Minimal line chart of the latest points of one series (react-native-skia). */
export function LineChart({ title, series }: { title: string; series: Series }) {
  const t = useTheme();
  const [width, setWidth] = useState(0);
  const { path, min, max, last } = useMemo(() => {
    const p = Skia.PathBuilder.Make();
    const n = series.v.length;
    if (n === 0 || width === 0) return { path: p.detach(), min: 0, max: 0, last: null };
    const lo = Math.min(...series.v);
    const hi = Math.max(...series.v);
    const span = hi - lo || 1;
    const t0 = series.t[0] ?? 0;
    const tSpan = (series.t[n - 1] ?? t0) - t0 || 1;
    series.v.forEach((v, i) => {
      const x = (((series.t[i] ?? t0) - t0) / tSpan) * width;
      const y = HEIGHT - ((v - lo) / span) * (HEIGHT - 8) - 4;
      if (i === 0) p.moveTo(x, y);
      else p.lineTo(x, y);
    });
    return { path: p.detach(), min: lo, max: hi, last: series.v[n - 1] ?? null };
  }, [series, width]);

  const fmt = (v: number) => `${Math.round(v * 100) / 100}`;
  return (
    <View style={{ gap: 4 }}>
      <Label variant="caption">
        {title}: {last === null ? "—" : `${fmt(last)} ${series.unit}`}
      </Label>
      <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ height: HEIGHT }}>
        {width > 0 && (
          <Canvas style={{ width, height: HEIGHT }}>
            <Path path={path} style="stroke" strokeWidth={2} color={t.colors.primary} />
          </Canvas>
        )}
      </View>
      <Label variant="caption" muted>
        min {fmt(min)} · max {fmt(max)}
      </Label>
    </View>
  );
}
