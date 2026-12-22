import { isLikelyObdAdapter } from "@obda/core";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Platform, TextInput } from "react-native";
import { isWebBluetoothSupported } from "../ble/web-bluetooth";
import { Button, Card, Label, ListRow, Notice, Screen, SectionTitle, Toggle } from "../components/ui";
import { connectionStore, useConnection } from "../connection";
import { useSettings } from "../store/settings";
import { useTheme } from "../theme/useTheme";

export default function ConnectScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const [ignitionOn, setIgnitionOn] = useState(false);
  const phase = useConnection((s) => s.phase);
  const devices = useConnection((s) => s.devices);
  const error = useConnection((s) => s.error);
  const warning = useConnection((s) => s.warning);
  const { startScan, stopScan, connect, connectSimulator } = connectionStore.getState();
  const engineerMode = useSettings((s) => s.engineerMode);
  const simHost = useSettings((s) => s.simHost);
  const simPort = useSettings((s) => s.simPort);
  const setSimulator = useSettings((s) => s.setSimulator);
  // Simulator mode: development builds, or engineer mode for demos.
  const showSimulator = __DEV__ || engineerMode;
  const inputStyle = {
    borderWidth: 1,
    borderColor: theme.colors.control,
    borderRadius: theme.radius.sm,
    padding: theme.spacing.md,
    minHeight: theme.layout.minTouch,
    fontSize: 16,
    color: theme.colors.text,
    backgroundColor: theme.colors.background,
  };

  useEffect(() => () => stopScan(), [stopScan]);

  const busy = phase === "connecting" || phase === "identifying";
  // Web: only Chromium browsers implement Web Bluetooth (not Safari/iOS, not Firefox).
  const bleSupported = Platform.OS !== "web" || isWebBluetoothSupported();

  return (
    <Screen title={t("connect.title")} back="close">
      <Card>
        <Toggle
          label={t("connect.ignition")}
          hint={t("connect.ignitionHint")}
          value={ignitionOn}
          onValueChange={setIgnitionOn}
          disabled={busy}
        />
      </Card>

      {error && <Notice tone="danger">{t(`connect.errors.${error}`)}</Notice>}

      {phase === "connected" ? (
        <>
          <Notice tone="success" title={t("diagnostics.connected")}>
            {warning ? t(`connect.warnings.${warning}`) : undefined}
          </Notice>
          <Button
            title={t("connect.done")}
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/diagnostics"))}
          />
        </>
      ) : busy ? (
        <Card>
          <ActivityIndicator color={theme.colors.primary} />
          <Label muted style={{ textAlign: "center" }}>
            {t(phase === "connecting" ? "connect.connecting" : "connect.identifying")}
          </Label>
        </Card>
      ) : (
        <>
          {bleSupported ? (
            <>
              <Button
                title={phase === "scanning" ? t("connect.stopScan") : t("connect.scan")}
                variant={phase === "scanning" ? "outline" : "primary"}
                icon={phase === "scanning" ? "stop" : "bluetooth"}
                onPress={() => (phase === "scanning" ? stopScan() : void startScan())}
              />
              {phase === "scanning" && devices.length === 0 && <Label muted>{t("connect.scanning")}</Label>}
              {phase !== "scanning" && devices.length === 0 && !error && (
                <Label muted>{t("connect.noDevices")}</Label>
              )}
            </>
          ) : (
            <Notice tone="warning">{t("connect.webUnsupported")}</Notice>
          )}
          {showSimulator && <SectionTitle>{t("simulator.title")}</SectionTitle>}
          {showSimulator && (
            <Card>
              <Label variant="caption" muted>
                {t("simulator.hint")}
              </Label>
              <TextInput
                accessibilityLabel={t("simulator.host")}
                value={simHost}
                onChangeText={(h) => setSimulator(h.trim(), simPort)}
                autoCapitalize="none"
                autoCorrect={false}
                style={inputStyle}
              />
              <TextInput
                accessibilityLabel={t("simulator.port")}
                value={String(simPort)}
                onChangeText={(p) => setSimulator(simHost, Number(p.replace(/\D/g, "")) || 0)}
                keyboardType="number-pad"
                style={inputStyle}
              />
              <Button
                variant="secondary"
                title={t("simulator.connect")}
                disabled={!simHost || simPort <= 0 || simPort > 65535}
                onPress={() => void connectSimulator({ host: simHost, port: simPort, ignitionOn })}
              />
            </Card>
          )}
          {devices.length > 0 && (
            <Card padded={false}>
              {devices.map((d, i) => (
                <ListRow
                  key={d.id}
                  divider={i > 0}
                  icon="bluetooth"
                  title={d.name ?? t("connect.unknownName")}
                  subtitle={
                    [
                      isLikelyObdAdapter(d) ? t("connect.likely") : null,
                      d.rssi != null ? `${d.rssi} dBm` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || undefined
                  }
                  onPress={() => void connect(d.id, { ignitionOn })}
                />
              ))}
            </Card>
          )}
        </>
      )}
    </Screen>
  );
}
