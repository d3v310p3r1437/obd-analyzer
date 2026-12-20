import { useFocusEffect, useLocalSearchParams } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Linking, Platform, View } from "react-native";
import { BACKEND_CONFIGURED, useSession } from "../../../auth";
import { LineChart } from "../../../components/LineChart";
import { ErrorCard, NotConfiguredCard, SignInCard } from "../../../components/telematics-ui";
import { Button, Card, Label, Screen } from "../../../components/ui";
import { RouteSketch } from "../../../map/RouteSketch";
import { buildMapLinks } from "../../../map/links";
import {
  TRIPS_PAGE,
  type Trip,
  buildHistoryView,
  devicesStore,
  historyStore,
  useDevices,
  useHistory,
} from "../../../telematics";
import { useTheme } from "../../../theme/useTheme";

const platform = Platform.OS === "android" ? "android" : Platform.OS === "ios" ? "ios" : "web";

/**
 * Battery voltage over the loaded days and the trips the device saw (P3-07). One day is loaded first,
 * "load older" adds the day before. Routes are shown only with the device's location consent.
 */
export default function DeviceHistoryScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const session = useSession((s) => s.status);
  const detail = useDevices((s) => s.detail);
  const history = useHistory((s) => s);
  const [tripsShown, setTripsShown] = useState(TRIPS_PAGE);

  useFocusEffect(
    useCallback(() => {
      if (!BACKEND_CONFIGURED || session !== "signed_in" || !id) return;
      if (devicesStore.getState().detail.deviceId !== id) void devicesStore.getState().loadDetail(id);
      if (historyStore.getState().deviceId !== id) {
        setTripsShown(TRIPS_PAGE);
        void historyStore.getState().load(id);
      }
    }, [id, session]),
  );

  const device = detail.deviceId === id ? detail.device : null;
  const mine = history.deviceId === id;
  const consent = device?.locationConsent ?? false;
  const view = useMemo(
    () => (mine ? buildHistoryView(history.points, consent) : null),
    [mine, history.points, consent],
  );

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("history.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen title={t("history.title")} back="back">
        <SignInCard text={t("devices.signInNeeded")} />
      </Screen>
    );
  }
  if (!id) return null;
  if (!mine || history.status === "loading" || history.status === "idle" || view === null) {
    return (
      <Screen title={t("history.title")} back="back">
        <ActivityIndicator color={theme.colors.primary} />
      </Screen>
    );
  }
  if (history.status === "error") {
    return (
      <Screen title={t("history.title")} back="back">
        <ErrorCard>{t(`devices.error.${history.error ?? "failed"}`)}</ErrorCard>
        <Button
          variant="secondary"
          icon="refresh"
          title={t("history.retry")}
          onPress={() => void historyStore.getState().load(id)}
        />
      </Screen>
    );
  }

  const since = history.loadedFrom === null ? null : new Date(history.loadedFrom).toLocaleString();
  const fmt = (v: number | null) => (v === null ? "—" : t("devices.voltageValue", { volts: v.toFixed(2) }));

  return (
    <Screen title={t("history.title")} back="back">
      {since !== null && (
        <Label variant="caption" muted>
          {t("history.since", { time: since })}
        </Label>
      )}

      <Card>
        <Label variant="heading">{t("history.voltage")}</Label>
        {view.voltage.t.length === 0 ? (
          <Label muted>{t("history.noData")}</Label>
        ) : (
          <>
            <LineChart title={t("devices.voltage")} series={view.voltage} />
            <Label variant="caption" muted>
              {t("history.voltageRange", { min: fmt(view.voltage.min), max: fmt(view.voltage.max) })}
            </Label>
          </>
        )}
        {history.truncated && (
          <Label variant="caption" muted>
            {t("history.truncated")}
          </Label>
        )}
      </Card>

      <Card>
        <Label variant="heading">{t("history.trips")}</Label>
        {view.tripsMissing && <Label muted>{t(`history.tripsMissing.${view.tripsMissing}`)}</Label>}
        {view.trips.slice(0, tripsShown).map((trip) => (
          <TripRow key={trip.startAt} trip={trip} />
        ))}
        {view.trips.length > tripsShown && (
          <Button
            variant="outline"
            title={t("history.moreTrips")}
            onPress={() => setTripsShown((n) => n + TRIPS_PAGE)}
          />
        )}
        {consent && (
          <Label variant="caption" muted>
            {t("map.privacy")}
          </Label>
        )}
      </Card>

      {history.error && <ErrorCard>{t(`devices.error.${history.error}`)}</ErrorCard>}
      {history.canLoadOlder && (
        <Button
          variant="outline"
          title={history.loadingOlder ? t("history.loading") : t("history.loadOlder")}
          disabled={history.loadingOlder}
          onPress={() => void historyStore.getState().loadOlder()}
        />
      )}
    </Screen>
  );
}

function TripRow({ trip }: { trip: Trip }) {
  const { t } = useTranslation();
  const theme = useTheme();
  const end = trip.path.at(-1);
  const links = end ? buildMapLinks(end, platform) : null;
  const minutes = Math.max(1, Math.round((trip.endAt - trip.startAt) / 60_000));
  return (
    <View style={{ gap: theme.spacing.xs, paddingVertical: theme.spacing.sm }}>
      <Label>
        {new Date(trip.startAt).toLocaleString()} → {new Date(trip.endAt).toLocaleTimeString()}
      </Label>
      <Label variant="caption" muted>
        {t("history.tripSummary", {
          km: trip.distanceKm.toFixed(1),
          minutes,
          speed: trip.maxSpeedKmh === null ? "—" : Math.round(trip.maxSpeedKmh),
        })}
      </Label>
      <RouteSketch path={trip.path} />
      {links && (
        <Button
          variant="secondary"
          icon="open-outline"
          title={t("history.openEnd")}
          onPress={() => void Linking.openURL(links.native).catch(() => undefined)}
        />
      )}
    </View>
  );
}
