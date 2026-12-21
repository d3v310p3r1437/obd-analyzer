import { PID_DEFINITIONS } from "@obda/core";
import { router } from "expo-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { EngineeringLinks, EngineeringLive } from "../../components/EngineeringLive";
import { LineChart } from "../../components/LineChart";
import {
  Button,
  Card,
  Chip,
  Icon,
  Label,
  Notice,
  Screen,
  SectionTitle,
  Segmented,
  StatGrid,
  StatTile,
  Toggle,
} from "../../components/ui";
import { useConnection } from "../../connection";
import { localized } from "../../dtc/dtc-store";
import { HZ_OPTIONS, MAX_SELECTED, type Hz } from "../../live/live-store";
import { liveStore, useLive } from "../../live";
import { useSettings } from "../../store/settings";
import { useTheme } from "../../theme/useTheme";

const MAX_CHARTS = 4;

function pidName(pid: number, lang: string): string {
  const def = PID_DEFINITIONS[pid];
  return def ? localized(def.name, lang) : `PID ${pid.toString(16).toUpperCase().padStart(2, "0")}`;
}

export default function LiveScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const connected = useConnection((s) => s.phase === "connected" && s.warning === null);
  const supported = useLive((s) => s.supported);
  const selected = useLive((s) => s.selected);
  const hz = useLive((s) => s.hz);
  const status = useLive((s) => s.status);
  const error = useLive((s) => s.error);
  const effective = useLive((s) => s.effectiveHz);
  const latest = useLive((s) => s.latest);
  const series = useLive((s) => s.series);
  const recordingId = useLive((s) => s.recordingId);
  const recordedCount = useLive((s) => s.recordedCount);
  const engineerMode = useSettings((s) => s.engineerMode);
  const store = liveStore.getState();

  useEffect(() => {
    if (connected && supported === null) void liveStore.getState().loadSupported();
  }, [connected, supported]);

  if (!connected) {
    return (
      <Screen title={t("live.title")} subtitle={t("live.subtitle")}>
        <Card>
          <View style={{ flexDirection: "row", gap: theme.spacing.md, alignItems: "center" }}>
            <Icon name="speedometer-outline" size={28} color={theme.colors.textMuted} />
            <Label variant="heading" style={{ flex: 1 }}>
              {t("live.notConnectedTitle")}
            </Label>
          </View>
          <Label muted>{t("live.notConnected")}</Label>
          <Button title={t("diagnostics.connect")} icon="bluetooth" onPress={() => router.push("/connect")} />
        </Card>
        {engineerMode && <EngineeringLinks />}
      </Screen>
    );
  }

  const streaming = status === "streaming";
  const charts = Object.entries(series).slice(0, MAX_CHARTS);

  return (
    <Screen title={t("live.title")} subtitle={t("live.subtitle")}>
      <Notice tone="warning">{t("live.drivingWarning")}</Notice>

      {!streaming && (
        <Card>
          <Label variant="label">{t("live.selectPids", { max: MAX_SELECTED })}</Label>
          {status === "loading" && <Label muted>{t("live.loading")}</Label>}
          {supported?.length === 0 && <Label muted>{t("live.noSupported")}</Label>}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm }}>
            {(supported ?? []).map((pid) => (
              <Chip
                key={pid}
                label={pidName(pid, i18n.language)}
                selected={selected.includes(pid)}
                disabled={!selected.includes(pid) && selected.length >= MAX_SELECTED}
                onPress={() => store.toggle(pid)}
              />
            ))}
          </View>
          <Label variant="label">{t("live.hz")}</Label>
          <Segmented<string>
            value={String(hz)}
            onChange={(v) => store.setHz(Number(v) as Hz)}
            options={HZ_OPTIONS.map((h) => ({ value: String(h), label: `${h} Hz` }))}
          />
        </Card>
      )}

      {error && <Notice tone="danger">{t(`live.errors.${error}`)}</Notice>}
      <Button
        title={streaming ? t("live.stop") : t("live.start")}
        variant={streaming ? "danger" : "primary"}
        icon={streaming ? "stop" : "play"}
        disabled={!streaming && selected.length === 0}
        onPress={() => void (streaming ? store.stop() : store.start())}
      />

      {streaming && (
        <Card>
          {effective !== null && (
            <Label variant="caption" muted>
              {t("live.effectiveHz", { hz: Math.round(effective * 10) / 10 })}
            </Label>
          )}
          <Toggle
            label={recordingId !== null ? t("live.recording", { count: recordedCount }) : t("live.record")}
            value={recordingId !== null}
            onValueChange={(on) => void (on ? store.startRecording() : store.stopRecording())}
          />
        </Card>
      )}

      {Object.keys(latest).length > 0 && <SectionTitle>{t("live.values")}</SectionTitle>}
      <StatGrid>
        {Object.values(latest).flatMap((sample) =>
          sample.pid.fields.map((f) => (
            <StatTile
              key={`${sample.ecu}:${sample.pid.pid}:${f.key}`}
              label={localized(sample.pid.name, i18n.language)}
              value={typeof f.value === "number" ? String(Math.round(f.value * 100) / 100) : String(f.value)}
              unit={f.unit}
            />
          )),
        )}
      </StatGrid>

      {engineerMode ? (
        <>
          {Object.keys(series).length > 0 && <EngineeringLive series={series} />}
          <EngineeringLinks />
        </>
      ) : (
        charts.map(([key, s]) => {
          const pid = Number(key.split(":")[1]);
          return (
            <Card key={key}>
              <LineChart title={pidName(pid, i18n.language)} series={s} />
            </Card>
          );
        })
      )}
    </Screen>
  );
}
