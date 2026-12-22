import { Canvas, Path, Skia } from "@shopify/react-native-skia";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View, type GestureResponderEvent } from "react-native";
import { cursorTime, seriesStats, valueAt, xForTime, type TimeRange } from "../engineering/chart-math";
import type { Series } from "../live/live-store";
import { useTheme } from "../theme/useTheme";
import { Label } from "./ui";

const HEIGHT = 90;

export interface ChartEntry {
  key: string;
  label: string;
  series: Series;
}

const fmt = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100) / 100}`);

function ChartRow({
  entry,
  range,
  cursorT,
  onCursor,
}: {
  entry: ChartEntry;
  range: TimeRange;
  cursorT: number | null;
  onCursor(t: number): void;
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  const [width, setWidth] = useState(0);
  const { series } = entry;
  const stats = useMemo(() => seriesStats(series), [series]);

  const path = useMemo(() => {
    const p = Skia.PathBuilder.Make();
    if (!stats || width === 0) return p.detach();
    const span = stats.max - stats.min || 1;
    series.v.forEach((v, i) => {
      const x = xForTime(series.t[i] ?? range.start, width, range);
      const y = HEIGHT - ((v - stats.min) / span) * (HEIGHT - 8) - 4;
      if (i === 0) p.moveTo(x, y);
      else p.lineTo(x, y);
    });
    return p.detach();
  }, [series, stats, width, range]);

  const cursorPath = useMemo(() => {
    if (cursorT === null || width === 0) return null;
    const x = xForTime(cursorT, width, range);
    return Skia.PathBuilder.Make().moveTo(x, 0).lineTo(x, HEIGHT).detach();
  }, [cursorT, width, range]);

  const atCursor = cursorT === null ? null : valueAt(series, cursorT);
  const unit = series.unit ? ` ${series.unit}` : "";
  const summary = t("engineering.chartSummary", {
    name: entry.label,
    current: `${fmt(stats?.last ?? null)}${unit}`,
    min: fmt(stats?.min ?? null),
    max: fmt(stats?.max ?? null),
  });

  const onTouch = (e: GestureResponderEvent) => onCursor(cursorTime(e.nativeEvent.locationX, width, range));

  return (
    <View style={{ gap: 2 }}>
      <Label variant="caption">
        {entry.label}: {fmt(stats?.last ?? null)}
        {unit}
        {cursorT !== null ? ` · ${t("engineering.atCursor")} ${fmt(atCursor)}${unit}` : ""}
      </Label>
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel={summary}
        onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
        onStartShouldSetResponder={() => true}
        onResponderGrant={onTouch}
        onResponderMove={onTouch}
        style={{
          height: HEIGHT,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: theme.radius.sm,
        }}
      >
        {width > 0 && (
          <Canvas style={{ width, height: HEIGHT }}>
            <Path path={path} style="stroke" strokeWidth={2} color={theme.colors.primary} />
            {cursorPath && (
              <Path path={cursorPath} style="stroke" strokeWidth={1} color={theme.colors.textMuted} />
            )}
          </Canvas>
        )}
      </View>
      <Label variant="caption" muted>
        min {fmt(stats?.min ?? null)} · max {fmt(stats?.max ?? null)}
      </Label>
    </View>
  );
}

/**
 * Stacked charts on one shared time axis (engineer mode). Touching a chart moves a cursor that
 * is drawn on every chart and shows each value at that moment.
 */
export function SyncedCharts({
  entries,
  range,
  cursorT,
  onCursor,
}: {
  entries: ChartEntry[];
  range: TimeRange | null;
  cursorT: number | null;
  onCursor(t: number): void;
}) {
  const { t } = useTranslation();
  const theme = useTheme();
  if (!range || entries.length === 0) return <Label muted>{t("engineering.noChartData")}</Label>;
  return (
    <View style={{ gap: theme.spacing.md }}>
      {entries.map((e) => (
        <ChartRow key={e.key} entry={e} range={range} cursorT={cursorT} onCursor={onCursor} />
      ))}
    </View>
  );
}
