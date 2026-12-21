import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../../platform/confirm";
import { ActivityIndicator, Switch, View } from "react-native";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ErrorCard, NotConfiguredCard, SignInCard, useAgeText, useNow } from "../../components/telematics-ui";
import { Button, Card, Label, Screen } from "../../components/ui";
import { MapView } from "../../map/MapView";
import { buildAlertRows, buildDeviceDetail, devicesStore, useDevices } from "../../telematics";
import { useTheme } from "../../theme/useTheme";

/** One T2 device: status, last telemetry, last position, alerts; location consent and unbind. */
export default function DeviceDetailScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const session = useSession((s) => s.status);
  const detail = useDevices((s) => s.detail);
  const vehicles = useDevices((s) => s.list.vehicles);
  const action = useDevices((s) => s.action);
  const now = useNow(30_000);
  const age = useAgeText();

  useFocusEffect(
    useCallback(() => {
      if (BACKEND_CONFIGURED && session === "signed_in" && id) void devicesStore.getState().loadDetail(id);
    }, [id, session]),
  );

  const current = detail.deviceId === id ? detail : null;
  const view = useMemo(
    () => (current?.device ? buildDeviceDetail(current.device, current.latest, vehicles, now) : null),
    [current?.device, current?.latest, vehicles, now],
  );
  const alerts = useMemo(() => buildAlertRows(current?.alerts ?? []), [current?.alerts]);

  const header = <Stack.Screen options={{ headerShown: true, title: t("devices.title") }} />;
  if (!BACKEND_CONFIGURED) {
    return (
      <Screen>
        {header}
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen>
        {header}
        <SignInCard text={t("devices.signInNeeded")} />
      </Screen>
    );
  }
  if (!id) return null;
  if (!view) {
    return (
      <Screen>
        {header}
        {current?.status === "error" && current.error ? (
          <ErrorCard>{t(`devices.error.${current.error}`)}</ErrorCard>
        ) : (
          <ActivityIndicator color={theme.colors.primary} />
        )}
      </Screen>
    );
  }

  const confirmConsent = (value: boolean) => {
    if (value) {
      void devicesStore.getState().setLocationConsent(id, true);
      return;
    }
    confirmAction({
      title: t("devices.consentWithdrawTitle"),
      message: t("devices.consentWithdrawText"),
      cancelLabel: t("devices.cancel"),
      confirmLabel: t("devices.consentWithdrawConfirm"),
      destructive: true,
      onConfirm: () => void devicesStore.getState().setLocationConsent(id, false),
    });
  };

  const confirmUnbind = () => {
    confirmAction({
      title: t("devices.unbindTitle"),
      message: t("devices.unbindText"),
      cancelLabel: t("devices.cancel"),
      confirmLabel: t("devices.unbindConfirm"),
      destructive: true,
      onConfirm: () =>
        void devicesStore
          .getState()
          .unbind(id)
          .then((ok) => {
            if (ok) router.back();
          }),
    });
  };

  const tel = view.telemetry;
  return (
    <Screen>
      {header}
      <Label variant="title">{view.vehicleName ?? t("devices.noVehicle")}</Label>
      <Card>
        <Label variant="caption" muted>
          {view.id}
        </Label>
        <Label>
          {t("devices.statusLabel")}: {t(view.statusKey)} · {t(`devices.connectivity.${view.connectivity}`)}
        </Label>
        <Label variant="caption" muted>
          {t("devices.lastSeen", { age: age(view.lastSeenAt, now) })}
        </Label>
        <Label variant="caption" muted>
          {t("devices.firmware")}: {view.firmwareVersion} · {t("devices.hardware")}: {view.hardwareRev}
        </Label>
      </Card>

      <Button
        title={t("remote.open")}
        onPress={() => router.push({ pathname: "/devices/remote/[id]", params: { id } })}
      />
      <Label variant="caption" muted>
        {t("remote.openHint")}
      </Label>

      {current?.partial && <ErrorCard>{t("devices.partial")}</ErrorCard>}

      <Card>
        <Label variant="heading">{t("devices.telemetry")}</Label>
        {tel ? (
          <>
            <Label>
              {t("devices.voltage")}: {t("devices.voltageValue", { volts: tel.volts })}
            </Label>
            <Label>
              {t("devices.powerState")}: {t(tel.powerKey)}
            </Label>
            <Label>
              {t("devices.ignitionLabel")}: {t(tel.ignition ? "devices.ignition.on" : "devices.ignition.off")}
            </Label>
            {tel.speedKmh !== null && (
              <Label>
                {t("devices.speed")}: {t("devices.speedValue", { kmh: Math.round(tel.speedKmh) })}
              </Label>
            )}
            {tel.coolantC !== null && (
              <Label>
                {t("devices.coolant")}: {t("devices.coolantValue", { celsius: Math.round(tel.coolantC) })}
              </Label>
            )}
            <Label variant="caption" muted>
              {t("devices.measuredAt", {
                time: `${new Date(tel.at).toLocaleString()} (${age(tel.at, now)})`,
              })}
            </Label>
          </>
        ) : (
          <Label muted>{t("devices.noTelemetry")}</Label>
        )}
        <Button
          title={t("history.open")}
          onPress={() => router.push({ pathname: "/devices/history/[id]", params: { id } })}
        />
      </Card>

      <Card>
        <Label variant="heading">{t("devices.position")}</Label>
        {view.position ? (
          <MapView position={view.position.e7} at={view.position.at} />
        ) : (
          view.positionMissing && <Label muted>{t(`devices.positionMissing.${view.positionMissing}`)}</Label>
        )}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: theme.spacing.md,
          }}
        >
          <View style={{ flex: 1 }}>
            <Label>{t("devices.consent")}</Label>
            <Label variant="caption" muted>
              {t("devices.consentHint")}
            </Label>
          </View>
          <Switch
            accessibilityLabel={t("devices.consent")}
            value={view.locationConsent}
            disabled={action.busy}
            onValueChange={confirmConsent}
          />
        </View>
      </Card>

      <Card>
        <Label variant="heading">{t("devices.alerts")}</Label>
        {alerts.length === 0 && <Label muted>{t("devices.noAlerts")}</Label>}
        {alerts.map((a) => (
          <View
            key={a.id}
            style={{
              borderLeftWidth: 4,
              borderLeftColor: theme.colors[a.colorToken],
              paddingLeft: theme.spacing.md,
              gap: 2,
            }}
          >
            <Label>
              {t(a.titleKey)} · {t(a.severityKey)}
            </Label>
            {a.details.map((d) => (
              <Label key={d.key} variant="caption" muted>
                {t(d.key, {
                  ...d.params,
                  ...(typeof d.params.at === "number"
                    ? { time: new Date(d.params.at).toLocaleString() }
                    : {}),
                })}
              </Label>
            ))}
            <Label variant="caption" muted>
              {new Date(a.at).toLocaleString()} ({age(a.at, now)})
            </Label>
          </View>
        ))}
      </Card>

      {action.error && <ErrorCard>{t(`devices.error.${action.error}`)}</ErrorCard>}
      <Button title={t("devices.unbind")} disabled={action.busy} onPress={confirmUnbind} />
    </Screen>
  );
}
