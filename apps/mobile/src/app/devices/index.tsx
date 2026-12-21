import { router, useFocusEffect } from "expo-router";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, View } from "react-native";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ErrorCard, NotConfiguredCard, SignInCard, useAgeText, useNow } from "../../components/telematics-ui";
import { Button, Card, Label, Screen } from "../../components/ui";
import { devicesStore, summarizeDevice, useDevices } from "../../telematics";
import { useTheme } from "../../theme/useTheme";

/** "Төхөөрөмж (T2)" (PLAN §6.5): the user's telematics devices. */
export default function DevicesScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const session = useSession((s) => s.status);
  const list = useDevices((s) => s.list);
  const now = useNow(30_000);
  const age = useAgeText();

  useFocusEffect(
    useCallback(() => {
      if (BACKEND_CONFIGURED && session === "signed_in") void devicesStore.getState().loadList();
    }, [session]),
  );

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
        {session === "loading" ? (
          <ActivityIndicator color={theme.colors.primary} />
        ) : (
          <SignInCard text={t("devices.signInNeeded")} />
        )}
      </Screen>
    );
  }

  const summaries = list.devices.map((d) => summarizeDevice(d, list.vehicles));
  return (
    <Screen title={t("devices.title")} back="back">
      {list.status === "loading" && summaries.length === 0 && (
        <ActivityIndicator color={theme.colors.primary} />
      )}
      {list.status === "error" && list.error && <ErrorCard>{t(`devices.error.${list.error}`)}</ErrorCard>}
      {list.status === "ready" && summaries.length === 0 && <Label muted>{t("devices.empty")}</Label>}

      {summaries.map((d) => (
        <Pressable
          key={d.id}
          accessibilityRole="button"
          onPress={() => router.push({ pathname: "/devices/[id]", params: { id: d.id } })}
        >
          <Card>
            <Label variant="heading">{d.vehicleName ?? t("devices.noVehicle")}</Label>
            <Label variant="caption" muted>
              {d.id} · {t(d.statusKey)}
            </Label>
            <Label variant="caption" muted>
              {t("devices.lastSeen", { age: age(d.lastSeenAt, now) })}
            </Label>
          </Card>
        </Pressable>
      ))}

      <View style={{ gap: theme.spacing.sm }}>
        <Button icon="add" title={t("devices.add")} onPress={() => router.push("/devices/claim")} />
        <Button
          variant="outline"
          icon="people-outline"
          title={t("access.shared.open")}
          onPress={() => router.push("/devices/shared")}
        />
        <Button
          variant="outline"
          icon="mail-open-outline"
          title={t("access.accept.open")}
          onPress={() => router.push("/devices/accept")}
        />
        <Button
          variant="outline"
          icon="business-outline"
          title={t("orgs.open")}
          onPress={() => router.push("/orgs")}
        />
        <Button
          variant="outline"
          icon="refresh"
          title={t("devices.refresh")}
          disabled={list.status === "loading"}
          onPress={() => void devicesStore.getState().loadList()}
        />
      </View>
    </Screen>
  );
}
