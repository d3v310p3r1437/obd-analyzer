// Sync state of the garage (P2-07 `/v1/sync`) for the garage tab: last sync, pending changes, notices,
// "sync now" and, when another account is signed in, the choice to use this phone's garage with it.

import { useTranslation } from "react-i18next";
import { confirmAction } from "../platform/confirm";
import { BACKEND_CONFIGURED, useSession } from "../auth";
import { garageSync, useGarageSync } from "../garage-sync";
import { useGarage } from "../store/garage";
import { useAgeText, useNow } from "./telematics-ui";
import { Button, Card, Label } from "./ui";

export function GarageSyncCard() {
  const { t } = useTranslation();
  const session = useSession((s) => s.status);
  const status = useGarageSync((s) => s.status);
  const error = useGarageSync((s) => s.error);
  const lastSyncedAt = useGarageSync((s) => s.lastSyncedAt);
  const pending = useGarageSync((s) => s.pendingIds.length);
  const notices = useGarageSync((s) => s.notices);
  const vehicles = useGarage((s) => s.vehicles);
  const now = useNow(30_000);
  const age = useAgeText();

  if (!BACKEND_CONFIGURED) return null;
  const nameOf = (id: string) => vehicles.find((v) => v.id === id)?.name ?? t("garage.unnamed");

  if (session !== "signed_in") {
    return (
      <Card>
        <Label variant="caption" muted>
          {t("garage.sync.signedOut")}
        </Label>
      </Card>
    );
  }

  if (status === "other_account") {
    const confirm = () =>
      confirmAction({
        title: t("garage.sync.otherAccountTitle"),
        message: t("garage.sync.otherAccountConfirm"),
        cancelLabel: t("devices.cancel"),
        confirmLabel: t("garage.sync.useHere"),
        onConfirm: () => void garageSync.getState().useWithThisAccount(),
      });
    return (
      <Card>
        <Label variant="heading">{t("garage.sync.otherAccountTitle")}</Label>
        <Label muted>{t("garage.sync.otherAccountText")}</Label>
        <Button title={t("garage.sync.useHere")} onPress={confirm} />
      </Card>
    );
  }

  const syncing = status === "syncing";
  return (
    <Card>
      <Label variant="caption" muted>
        {syncing
          ? t("garage.sync.syncing")
          : lastSyncedAt === null
            ? t("garage.sync.never")
            : t("garage.sync.last", { age: age(lastSyncedAt, now) })}
        {pending > 0 ? ` · ${t("garage.sync.pending", { n: pending })}` : ""}
      </Label>
      {status === "error" && error && (
        <Label variant="caption" muted>
          {t("garage.sync.failed")} {t(`devices.error.${error}`)}
        </Label>
      )}
      {notices.map((n, i) => (
        <Label key={`${n.vehicleId}-${n.code}-${i}`} variant="caption">
          {t(`garage.sync.notice.${n.code}`, { name: nameOf(n.vehicleId) })}
        </Label>
      ))}
      {notices.length > 0 && (
        <Button
          variant="ghost"
          title={t("garage.sync.dismiss")}
          onPress={() => garageSync.getState().dismissNotices()}
        />
      )}
      <Button
        variant="secondary"
        icon="sync"
        title={t("garage.sync.now")}
        disabled={syncing}
        onPress={() => void garageSync.getState().sync()}
      />
    </Card>
  );
}
