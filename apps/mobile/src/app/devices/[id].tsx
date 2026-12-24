import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../../platform/confirm";
import { ActivityIndicator, View } from "react-native";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ErrorCard, NotConfiguredCard, SignInCard, useAgeText, useNow } from "../../components/telematics-ui";
import {
  Badge,
  Button,
  Card,
  InfoRow,
  Label,
  Screen,
  SectionTitle,
  StatGrid,
  StatTile,
  Toggle,
} from "../../components/ui";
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

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("devices.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen title={t("devices.title")} back="back">
        <SignInCard text={t("devices.signInNeeded")} />
      </Screen>
    );
  }
  if (!id) return null;
  if (!view) {
    return (
      <Screen title={t("devices.title")} back="back">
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
          .unbind(id, { message: t("devices.unbindStepUp"), cancelLabel: t("devices.cancel") })
          .then((ok) => {
            if (ok) router.back();
          }),
    });
  };

  const tel = view.telemetry;
  return (
    <Screen title={view.vehicleName ?? t("devices.noVehicle")} back="back">
      <Card>
        <View style={{ flexDirection: "row", gap: theme.spacing.sm, flexWrap: "wrap" }}>
          <Badge
            tone={
              view.connectivity === "recent"
                ? "success"
                : view.connectivity === "quiet"
                  ? "warning"
                  : "neutral"
            }
            icon={
              view.connectivity === "recent"
                ? "radio-outline"
                : view.connectivity === "sleeping"
                  ? "moon-outline"
                  : "cloud-offline-outline"
            }
            text={t(`devices.connectivity.${view.connectivity}`)}
          />
          <Badge tone="neutral" text={t(view.statusKey)} />
        </View>
        <Label variant="caption" muted>
          {t("devices.lastSeen", { age: age(view.lastSeenAt, now) })}
        </Label>
        <InfoRow label="ID" value={view.id} />
        <InfoRow
          label={t("devices.firmware")}
          value={`${view.firmwareVersion} · ${t("devices.hardware")} ${view.hardwareRev}`}
        />
      </Card>

      <Button
        icon="key-outline"
        title={t("remote.open")}
        onPress={() => router.push({ pathname: "/devices/remote/[id]", params: { id } })}
      />
      <Label variant="caption" muted>
        {t("remote.openHint")}
      </Label>

      <Button
        variant="outline"
        icon="people-outline"
        title={t("access.open")}
        onPress={() => router.push({ pathname: "/devices/access/[id]", params: { id } })}
      />
      <Label variant="caption" muted>
        {t("access.openHint")}
      </Label>

      <Button
        variant="outline"
        icon="construct-outline"
        title={t("orgs.service.open")}
        onPress={() => router.push({ pathname: "/devices/service/[id]", params: { id } })}
      />
      <Label variant="caption" muted>
        {t("orgs.service.openHint")}
      </Label>

      {current?.partial && <ErrorCard>{t("devices.partial")}</ErrorCard>}

      <SectionTitle>{t("devices.telemetry")}</SectionTitle>
      {tel ? (
        <>
          <StatGrid>
            <StatTile
              icon="battery-half-outline"
              tone={Number(tel.volts) < 12.2 ? "warning" : "success"}
              label={t("devices.voltage")}
              value={String(tel.volts)}
              unit="V"
            />
            <StatTile icon="flash-outline" label={t("devices.powerState")} value={t(tel.powerKey)} />
            <StatTile
              icon="key-outline"
              label={t("devices.ignitionLabel")}
              value={t(tel.ignition ? "devices.ignition.on" : "devices.ignition.off")}
            />
            {tel.speedKmh !== null && (
              <StatTile
                icon="speedometer-outline"
                label={t("devices.speed")}
                value={String(Math.round(tel.speedKmh))}
                unit="km/h"
              />
            )}
            {tel.coolantC !== null && (
              <StatTile
                icon="thermometer-outline"
                label={t("devices.coolant")}
                value={String(Math.round(tel.coolantC))}
                unit="°C"
              />
            )}
          </StatGrid>
          <Label variant="caption" muted>
            {t("devices.measuredAt", {
              time: `${new Date(tel.at).toLocaleString()} (${age(tel.at, now)})`,
            })}
          </Label>
        </>
      ) : (
        <Label muted>{t("devices.noTelemetry")}</Label>
      )}
      <Card>
        <Button
          variant="secondary"
          icon="map-outline"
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
        <Toggle
          label={t("devices.consent")}
          hint={t("devices.consentHint")}
          value={view.locationConsent}
          disabled={action.busy}
          onValueChange={confirmConsent}
        />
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
              paddingVertical: theme.spacing.xs,
              gap: 4,
            }}
          >
            <View
              style={{ flexDirection: "row", gap: theme.spacing.sm, alignItems: "center", flexWrap: "wrap" }}
            >
              <Label variant="label">{t(a.titleKey)}</Label>
              <Badge
                tone={
                  a.colorToken === "severityCritical"
                    ? "danger"
                    : a.colorToken === "severityMedium"
                      ? "warning"
                      : "info"
                }
                text={t(a.severityKey)}
              />
            </View>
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
      <Button
        variant="danger"
        icon="unlink-outline"
        title={t("devices.unbind")}
        disabled={action.busy}
        onPress={confirmUnbind}
      />
    </Screen>
  );
}
