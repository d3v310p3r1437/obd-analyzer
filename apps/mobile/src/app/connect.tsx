import { isLikelyObdAdapter } from "@obda/core";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Platform, Pressable, Switch, TextInput, View } from "react-native";
import { isWebBluetoothSupported } from "../ble/web-bluetooth";
import { Button, Card, Label, Screen } from "../components/ui";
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
    borderColor: theme.colors.border,
    borderRadius: theme.radius.sm,
    padding: theme.spacing.sm,
    color: theme.colors.text,
    backgroundColor: theme.colors.background,
  };

  useEffect(() => () => stopScan(), [stopScan]);

  const busy = phase === "connecting" || phase === "identifying";
  // Web: only Chromium browsers implement Web Bluetooth (not Safari/iOS, not Firefox).
  const bleSupported = Platform.OS !== "web" || isWebBluetoothSupported();

  return (
    <Screen>
      <Label variant="title">{t("connect.title")}</Label>

      <Card>
        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
          <View style={{ flex: 1 }}>
            <Label variant="heading">{t("connect.ignition")}</Label>
            <Label variant="caption" muted>
              {t("connect.ignitionHint")}
            </Label>
          </View>
          <Switch value={ignitionOn} onValueChange={setIgnitionOn} disabled={busy} />
        </View>
      </Card>

      {error && (
        <Card>
          <Label>{t(`connect.errors.${error}`)}</Label>
        </Card>
      )}

      {phase === "connected" ? (
        <Card>
          <Label variant="heading">{t("diagnostics.connected")}</Label>
          {warning && <Label muted>{t(`connect.warnings.${warning}`)}</Label>}
          <Button title={t("connect.done")} onPress={() => router.back()} />
        </Card>
      ) : busy ? (
        <Card>
          <ActivityIndicator color={theme.colors.primary} />
          <Label muted>{t(phase === "connecting" ? "connect.connecting" : "connect.identifying")}</Label>
        </Card>
      ) : (
        <>
          {bleSupported ? (
            <>
              <Button
                title={phase === "scanning" ? t("connect.stopScan") : t("connect.scan")}
                onPress={() => (phase === "scanning" ? stopScan() : void startScan())}
              />
              {phase === "scanning" && devices.length === 0 && <Label muted>{t("connect.scanning")}</Label>}
              {phase !== "scanning" && devices.length === 0 && !error && (
                <Label muted>{t("connect.noDevices")}</Label>
              )}
            </>
          ) : (
            <Card>
              <Label>{t("connect.webUnsupported")}</Label>
            </Card>
          )}
          {showSimulator && (
            <Card>
              <Label variant="heading">{t("simulator.title")}</Label>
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
                title={t("simulator.connect")}
                disabled={!simHost || simPort <= 0 || simPort > 65535}
                onPress={() => void connectSimulator({ host: simHost, port: simPort, ignitionOn })}
              />
            </Card>
          )}
          {devices.map((d) => (
            <Pressable
              key={d.id}
              accessibilityRole="button"
              onPress={() => void connect(d.id, { ignitionOn })}
            >
              <Card>
                <Label variant="heading">{d.name ?? t("connect.unknownName")}</Label>
                <Label variant="caption" muted>
                  {[
                    isLikelyObdAdapter(d) ? t("connect.likely") : null,
                    d.rssi != null ? `${d.rssi} dBm` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Label>
              </Card>
            </Pressable>
          ))}
        </>
      )}
    </Screen>
  );
}
