import { PID_DEFINITIONS } from "@obda/core";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Switch, View } from "react-native";
import { EngineeringLinks, EngineeringLive } from "../../components/EngineeringLive";
import { LineChart } from "../../components/LineChart";
import { Button, Card, Label, Screen, Segmented } from "../../components/ui";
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
      <Screen>
        <Label variant="title">{t("live.title")}</Label>
        <Card>
          <Label muted>{t("live.notConnected")}</Label>
        </Card>
        {engineerMode && <EngineeringLinks />}
      </Screen>
    );
  }

  const streaming = status === "streaming";
  const charts = Object.entries(series).slice(0, MAX_CHARTS);

  return (
    <Screen>
      <Label variant="title">{t("live.title")}</Label>
      <Card>
        <Label variant="caption">{t("live.drivingWarning")}</Label>
      </Card>

      {!streaming && (
        <Card>
          <Label variant="heading">{t("live.selectPids", { max: MAX_SELECTED })}</Label>
          {status === "loading" && <Label muted>{t("live.loading")}</Label>}
          {supported?.length === 0 && <Label muted>{t("live.noSupported")}</Label>}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm }}>
            {(supported ?? []).map((pid) => {
              const on = selected.includes(pid);
              return (
                <Pressable
                  key={pid}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  onPress={() => store.toggle(pid)}
                  style={{
                    paddingVertical: theme.spacing.xs,
                    paddingHorizontal: theme.spacing.sm,
                    borderRadius: theme.radius.sm,
                    borderWidth: 1,
                    borderColor: on ? theme.colors.primary : theme.colors.border,
                    backgroundColor: on ? theme.colors.primary : theme.colors.surface,
                  }}
                >
                  <Label variant="caption">{pidName(pid, i18n.language)}</Label>
                </Pressable>
              );
            })}
          </View>
          <Label variant="heading">{t("live.hz")}</Label>
          <Segmented<string>
            value={String(hz)}
            onChange={(v) => store.setHz(Number(v) as Hz)}
            options={HZ_OPTIONS.map((h) => ({ value: String(h), label: `${h} Hz` }))}
          />
        </Card>
      )}

      {error && <Label muted>{t(`live.errors.${error}`)}</Label>}
      <Button
        title={streaming ? t("live.stop") : t("live.start")}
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
            <View style={{ flex: 1 }}>
              <Label>
                {recordingId !== null ? t("live.recording", { count: recordedCount }) : t("live.record")}
              </Label>
            </View>
            <Switch
              value={recordingId !== null}
              onValueChange={(on) => void (on ? store.startRecording() : store.stopRecording())}
            />
          </View>
        </Card>
      )}

      {Object.values(latest).map((sample) => (
        <Label key={`${sample.ecu}:${sample.pid.pid}`}>
          {localized(sample.pid.name, i18n.language)}:{" "}
          {sample.pid.fields
            .map((f) =>
              typeof f.value === "number" ? `${Math.round(f.value * 100) / 100} ${f.unit}` : String(f.value),
            )
            .join(", ")}
        </Label>
      ))}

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
