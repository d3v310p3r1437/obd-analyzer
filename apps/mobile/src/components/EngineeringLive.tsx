import { router } from "expo-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { engineeringStore, useEngineering } from "../engineering";
import { sharedTimeRange } from "../engineering/chart-math";
import { seriesLabel } from "../engineering/pid-info";
import type { Series } from "../live/live-store";
import { useTheme } from "../theme/useTheme";
import { SyncedCharts, type ChartEntry } from "./SyncedCharts";
import { Button, Card, Label, ListRow, SectionTitle } from "./ui";

/** 8 PIDs, some with several numeric fields (e.g. O2 sensor voltage + trim). */
export const MAX_ENGINEER_CHARTS = 16;

/** Chart entries for series keyed `${ecu}:${pid}:${field}`, in a stable order. */
export function chartEntries(series: Record<string, Series>, language: string): ChartEntry[] {
  return Object.keys(series)
    .sort()
    .slice(0, MAX_ENGINEER_CHARTS)
    .flatMap((key) => {
      const s = series[key];
      return s ? [{ key, label: seriesLabel(key, language), series: s }] : [];
    });
}

/** Buttons to the engineer-mode screens; shown whether or not an adapter is connected. */
export function EngineeringLinks() {
  const { t } = useTranslation();
  return (
    <>
      <SectionTitle>{t("engineering.title")}</SectionTitle>
      <Card padded={false}>
        <ListRow
          icon="albums-outline"
          title={t("engineering.recordings")}
          onPress={() => router.push("/recordings")}
        />
        <ListRow
          divider
          icon="qr-code-outline"
          title={t("engineering.shareQr")}
          onPress={() => router.push("/share-qr")}
        />
      </Card>
    </>
  );
}

/** Engineer-mode live charts: all selected values stacked on one time axis, pause, cursor, CSV. */
export function EngineeringLive({ series }: { series: Record<string, Series> }) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const [frozen, setFrozen] = useState<Record<string, Series> | null>(null);
  const [cursorT, setCursorT] = useState<number | null>(null);
  const exportStatus = useEngineering((s) => s.exportStatus);
  const error = useEngineering((s) => s.error);

  const shown = frozen ?? series;
  const entries = useMemo(() => chartEntries(shown, i18n.language), [shown, i18n.language]);
  const range = useMemo(() => sharedTimeRange(entries.map((e) => e.series)), [entries]);

  return (
    <Card>
      <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
        <View style={{ flex: 1 }}>
          <Button
            variant="outline"
            icon={frozen ? "play" : "pause"}
            title={frozen ? t("engineering.resume") : t("engineering.pause")}
            onPress={() => {
              setFrozen(frozen ? null : series);
              if (frozen) setCursorT(null);
            }}
          />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            variant="outline"
            title={t("engineering.clearCursor")}
            disabled={cursorT === null}
            onPress={() => setCursorT(null)}
          />
        </View>
      </View>
      {frozen && (
        <Label variant="caption" muted>
          {t("engineering.pausedHint")}
        </Label>
      )}
      <SyncedCharts entries={entries} range={range} cursorT={cursorT} onCursor={setCursorT} />
      <Button
        variant="secondary"
        icon="download-outline"
        title={exportStatus === "exporting" ? t("engineering.exporting") : t("engineering.exportCsv")}
        disabled={exportStatus === "exporting" || entries.length === 0}
        onPress={() => void engineeringStore.getState().exportLive()}
      />
      {error && (
        <Label variant="caption" muted>
          {t(`engineering.errors.${error}`)}
        </Label>
      )}
    </Card>
  );
}
