import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../../platform/confirm";
import { BACKEND_CONFIGURED } from "../../auth";
import { Field } from "../../components/telematics-ui";
import { Button, Card, Label, Screen, Toggle } from "../../components/ui";
import { shareableVin, useGarageSync } from "../../garage-sync";
import { useServiceNotes } from "../../service-notes";
import { MAX_VEHICLE_NAME, garageStore, useGarage } from "../../store/garage";

/**
 * One garage vehicle: name, whether its VIN may go to the server (off until the user turns it on), its
 * sync state, and removing it. The full VIN is never shown here, only its masked form.
 */
export default function VehicleScreen() {
  const { t } = useTranslation();
  const { id } = useLocalSearchParams<{ id: string }>();
  const vehicle = useGarage((s) => s.vehicles.find((v) => v.id === id) ?? null);
  const pending = useGarageSync((s) => (id ? s.pendingIds.includes(id) : false));
  const syncStatus = useGarageSync((s) => s.status);
  const noteCount = useServiceNotes((s) => s.notes.filter((n) => n.vehicleId === id).length);
  const [name, setName] = useState(vehicle?.name ?? "");

  useEffect(() => setName(vehicle?.name ?? ""), [vehicle?.name]);

  if (!id || vehicle === null) {
    return (
      <Screen title={t("garage.vehicle.title")} back="back">
        <Label muted>{t("garage.vehicle.missing")}</Label>
      </Screen>
    );
  }

  const canShareVin = shareableVin(vehicle.vin) !== null;
  const syncKey = !BACKEND_CONFIGURED
    ? "garage.vehicle.localOnly"
    : pending || syncStatus === "signed_out" || syncStatus === "other_account"
      ? "garage.vehicle.pending"
      : "garage.vehicle.synced";

  const confirmRemove = () =>
    confirmAction({
      title: t("garage.vehicle.removeTitle"),
      message: t("garage.vehicle.removeText"),
      cancelLabel: t("devices.cancel"),
      confirmLabel: t("garage.vehicle.removeConfirm"),
      destructive: true,
      onConfirm: () => {
        garageStore.getState().removeVehicle(id);
        router.back();
      },
    });

  return (
    <Screen title={vehicle.name ?? t("garage.unnamed")} back="back">
      <Label variant="caption" muted>
        {vehicle.vinMasked ?? t("garage.noVin")} · {t(syncKey)}
      </Label>

      <Card>
        <Field
          label={t("garage.vehicle.name")}
          placeholder={t("garage.unnamed")}
          value={name}
          onChangeText={setName}
          maxLength={MAX_VEHICLE_NAME}
        />
        <Button
          icon="checkmark"
          title={t("garage.vehicle.save")}
          disabled={(name.trim() || null) === vehicle.name}
          onPress={() => garageStore.getState().renameVehicle(id, name)}
        />
      </Card>

      <Button
        variant="secondary"
        icon="construct-outline"
        title={noteCount > 0 ? t("serviceNotes.openCount", { count: noteCount }) : t("serviceNotes.open")}
        onPress={() => router.push({ pathname: "/garage/notes/[id]", params: { id } })}
      />

      {BACKEND_CONFIGURED && (
        <Card>
          <Toggle
            label={t("garage.vehicle.shareVin")}
            hint={canShareVin ? t("garage.vehicle.shareVinHint") : t("garage.vehicle.shareVinNoVin")}
            value={vehicle.shareVin === true}
            disabled={!canShareVin && vehicle.shareVin !== true}
            onValueChange={(on) => garageStore.getState().setShareVin(id, on)}
          />
          {!canShareVin && vehicle.vinMasked !== null && vehicle.shareVin !== false && (
            <Button
              variant="outline"
              title={t("garage.vehicle.clearServerVin")}
              onPress={() => garageStore.getState().setShareVin(id, false)}
            />
          )}
        </Card>
      )}

      <Button
        variant="danger"
        icon="trash-outline"
        title={t("garage.vehicle.remove")}
        onPress={confirmRemove}
      />
    </Screen>
  );
}
