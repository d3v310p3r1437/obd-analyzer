import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../platform/confirm";
import { View } from "react-native";
import { SyncedCharts } from "../components/SyncedCharts";
import { chartEntries } from "../components/EngineeringLive";
import { Button, Card, Label, Screen, Segmented } from "../components/ui";
import { engineeringStore, useEngineering } from "../engineering";
import { sharedTimeRange } from "../engineering/chart-math";
import { pidName } from "../engineering/pid-info";
import { REPLAY_SPEEDS, formatClock, seriesAt } from "../engineering/replay";
import type { RecordingSummary } from "../live/sqlite-library";
import { useGarage } from "../store/garage";
import { useSettings } from "../store/settings";
import { useTheme } from "../theme/useTheme";

const SKIP_MS = 10_000;
const TICK_MS = 100;

function ReplayPanel() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const replay = useEngineering((s) => s.replay);
  const clock = useEngineering((s) => s.clock);
  const [cursorT, setCursorT] = useState<number | null>(null);
  const store = engineeringStore.getState();

  useEffect(() => {
    if (!clock.playing) return;
    const timer = setInterval(() => engineeringStore.getState().tick(), TICK_MS);
    return () => clearInterval(timer);
  }, [clock.playing]);

  const series = useMemo(
    () => (replay ? seriesAt(replay.data, clock.positionMs) : {}),
    [replay, clock.positionMs],
  );
  const entries = useMemo(() => chartEntries(series, i18n.language), [series, i18n.language]);
  const range = useMemo(() => sharedTimeRange(entries.map((e) => e.series)), [entries]);
  if (!replay) return null;

  const duration = replay.data.durationMs;
  return (
    <Card>
      <Label variant="heading">{t("engineering.replayTitle")}</Label>
      <Label variant="caption" muted>
        {new Date(replay.summary.startedAt).toLocaleString(i18n.language)}
      </Label>
      <Label>
        {t("engineering.position", {
          position: formatClock(clock.positionMs),
          duration: formatClock(duration),
        })}
      </Label>
      <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
        <View style={{ flex: 1 }}>
          <Button
            variant="outline"
            icon="play-back"
            title={t("engineering.back10")}
            onPress={() => store.seek(clock.positionMs - SKIP_MS)}
          />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            icon={clock.playing ? "pause" : "play"}
            title={clock.playing ? t("engineering.pausePlayback") : t("engineering.play")}
            disabled={duration === 0}
            onPress={() => (clock.playing ? store.pause() : store.play())}
          />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            variant="outline"
            icon="play-forward"
            title={t("engineering.forward10")}
            onPress={() => store.seek(clock.positionMs + SKIP_MS)}
          />
        </View>
      </View>
      <Label variant="caption">{t("engineering.speed")}</Label>
      <Segmented<string>
        value={String(clock.speed)}
        onChange={(v) => store.setSpeed(Number(v))}
        options={REPLAY_SPEEDS.map((s) => ({ value: String(s), label: `${s}×` }))}
      />
      <SyncedCharts entries={entries} range={range} cursorT={cursorT} onCursor={setCursorT} />
      <Button variant="outline" title={t("engineering.closeReplay")} onPress={() => store.closeReplay()} />
    </Card>
  );
}

function RecordingRow({ rec, vehicleName }: { rec: RecordingSummary; vehicleName: string | null }) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const exporting = useEngineering((s) => s.exportStatus === "exporting");
  const store = engineeringStore.getState();
  const inProgress = rec.endedAt === null;

  const confirmDelete = () =>
    confirmAction({
      title: t("engineering.deleteTitle"),
      message: t("engineering.deleteBody"),
      cancelLabel: t("engineering.cancel"),
      confirmLabel: t("engineering.delete"),
      destructive: true,
      onConfirm: () => void engineeringStore.getState().deleteRecording(rec.id),
    });

  return (
    <Card>
      <Label variant="heading">{new Date(rec.startedAt).toLocaleString(i18n.language)}</Label>
      <Label variant="caption" muted>
        {vehicleName ?? t("engineering.unknownVehicle")} ·{" "}
        {inProgress
          ? t("engineering.inProgress")
          : formatClock((rec.endedAt ?? rec.startedAt) - rec.startedAt)}{" "}
        · {t("engineering.recordingMeta", { count: rec.sampleCount, hz: rec.hz })}
      </Label>
      <Label variant="caption">{rec.pids.map((p) => pidName(p, i18n.language)).join(", ")}</Label>
      <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
        <View style={{ flex: 1 }}>
          <Button
            variant="secondary"
            icon="play"
            title={t("engineering.replay")}
            disabled={rec.sampleCount === 0}
            onPress={() => void store.openReplay(rec.id)}
          />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            variant="outline"
            icon="download-outline"
            title={t("engineering.exportCsv")}
            disabled={exporting || inProgress || rec.sampleCount === 0}
            onPress={() => void store.exportRecording(rec.id)}
          />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            variant="danger"
            icon="trash-outline"
            title={t("engineering.delete")}
            disabled={inProgress}
            onPress={confirmDelete}
          />
        </View>
      </View>
    </Card>
  );
}

export default function RecordingsScreen() {
  const { t } = useTranslation();
  const engineerMode = useSettings((s) => s.engineerMode);
  const recordings = useEngineering((s) => s.recordings);
  const listStatus = useEngineering((s) => s.listStatus);
  const error = useEngineering((s) => s.error);
  const vehicles = useGarage((s) => s.vehicles);

  useEffect(() => {
    if (engineerMode) void engineeringStore.getState().loadRecordings();
  }, [engineerMode]);

  if (!engineerMode) {
    return (
      <Screen title={t("engineering.recordingsTitle")} back="close">
        <Card>
          <Label muted>{t("engineering.errors.disabled")}</Label>
        </Card>
      </Screen>
    );
  }

  return (
    <Screen title={t("engineering.recordingsTitle")} back="close">
      <ReplayPanel />
      {error && <Label muted>{t(`engineering.errors.${error}`)}</Label>}
      {listStatus === "loading" && <Label muted>{t("engineering.loading")}</Label>}
      {listStatus === "done" && recordings.length === 0 && (
        <Label muted>{t("engineering.noRecordings")}</Label>
      )}
      {recordings.map((rec) => (
        <RecordingRow
          key={rec.id}
          rec={rec}
          vehicleName={vehicles.find((v) => v.id === rec.vehicleId)?.name ?? null}
        />
      ))}
    </Screen>
  );
}
