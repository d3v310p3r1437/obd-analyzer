import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator } from "react-native";
import { type AccessErrorKey, accessApi, accessErrorOf } from "../../access";
import type { SharedDevice } from "../../api/schemas";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ErrorCard, NotConfiguredCard, SignInCard } from "../../components/telematics-ui";
import { Button, Card, Label, Screen } from "../../components/ui";
import { confirmAction } from "../../platform/confirm";
import { useTheme } from "../../theme/useTheme";

/** Cars other people shared with the signed-in user, and leaving a share (docs/specs/access-control.md). */
export default function SharedDevicesScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const session = useSession((s) => s.status);
  const [items, setItems] = useState<SharedDevice[] | null>(null);
  const [error, setError] = useState<AccessErrorKey | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems(await accessApi.listShared());
      setError(null);
    } catch (err) {
      setError(accessErrorOf(err));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      if (BACKEND_CONFIGURED && session === "signed_in") void load();
    }, [load, session]),
  );

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("access.shared.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen title={t("access.shared.title")} back="back">
        <SignInCard text={t("access.signInNeeded")} />
      </Screen>
    );
  }

  const leave = (d: SharedDevice) =>
    confirmAction({
      title: t("access.shared.leaveTitle"),
      message: t("access.shared.leaveText"),
      cancelLabel: t("access.cancel"),
      confirmLabel: t("access.shared.leave"),
      destructive: true,
      onConfirm: () =>
        void (async () => {
          setBusy(true);
          try {
            await accessApi.endGrant(d.deviceId, d.grantId);
          } catch (err) {
            setError(accessErrorOf(err));
          } finally {
            setBusy(false);
            void load();
          }
        })(),
    });

  return (
    <Screen title={t("access.shared.title")} back="back">
      {error !== null && <ErrorCard>{t(`access.error.${error}`)}</ErrorCard>}
      {items === null && error === null && <ActivityIndicator color={theme.colors.primary} />}
      {items !== null && items.length === 0 && <Label muted>{t("access.shared.empty")}</Label>}
      {items?.map((d) => (
        <Card key={d.grantId}>
          <Label variant="heading">
            {[d.vehicle?.make, d.vehicle?.model, d.vehicle?.year].filter((v) => v != null).join(" ") ||
              d.deviceId}
          </Label>
          <Label variant="caption" muted>
            {t(`access.role.${d.role}`)} ·{" "}
            {d.expiresAt === null
              ? t("access.noEnd")
              : t("access.until", { date: new Date(d.expiresAt).toLocaleString(i18n.language) })}
          </Label>
          {d.pending && <Label muted>{t("access.shared.pending")}</Label>}
          {!d.pending && !d.locationAllowed && (
            <Label variant="caption" muted>
              {t("access.shared.noLocation")}
            </Label>
          )}
          <Label variant="caption" muted>
            {t("access.shared.commands", {
              list: d.commands.map((c) => t(`remote.command.${c}`, { defaultValue: c })).join(", "),
            })}
          </Label>
          <Button
            icon="key-outline"
            title={t("access.shared.control")}
            onPress={() =>
              router.push({ pathname: "/devices/remote/[id]", params: { id: d.deviceId, shared: "1" } })
            }
          />
          <Button
            variant="outline"
            title={t("access.shared.leave")}
            disabled={busy}
            onPress={() => leave(d)}
          />
        </Card>
      ))}
    </Screen>
  );
}
