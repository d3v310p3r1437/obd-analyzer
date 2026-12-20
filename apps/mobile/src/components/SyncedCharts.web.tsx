// Web build of ./SyncedCharts.tsx: the same charts as inline SVG (react-native-skia is not loaded on the web).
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
    if (!stats || width === 0) return "";
    const span = stats.max - stats.min || 1;
    return series.v
      .map((v, i) => {
        const x = xForTime(series.t[i] ?? range.start, width, range);
        const y = HEIGHT - ((v - stats.min) / span) * (HEIGHT - 8) - 4;
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(" ");
  }, [series, stats, width, range]);

  const cursorX = cursorT === null || width === 0 ? null : xForTime(cursorT, width, range);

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
          <svg width={width} height={HEIGHT} aria-hidden="true" style={{ pointerEvents: "none" }}>
            <path d={path} fill="none" stroke={theme.colors.primary} strokeWidth={2} />
            {cursorX !== null && (
              <line
                x1={cursorX}
                y1={0}
                x2={cursorX}
                y2={HEIGHT}
                stroke={theme.colors.textMuted}
                strokeWidth={1}
              />
            )}
          </svg>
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
