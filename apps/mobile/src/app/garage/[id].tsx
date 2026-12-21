import { Stack, router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../../platform/confirm";
import { Switch, View } from "react-native";
import { BACKEND_CONFIGURED } from "../../auth";
import { Field } from "../../components/telematics-ui";
import { Button, Card, Label, Screen } from "../../components/ui";
import { shareableVin, useGarageSync } from "../../garage-sync";
import { MAX_VEHICLE_NAME, garageStore, useGarage } from "../../store/garage";
import { useTheme } from "../../theme/useTheme";

/**
 * One garage vehicle: name, whether its VIN may go to the server (off until the user turns it on), its
 * sync state, and removing it. The full VIN is never shown here, only its masked form.
 */
export default function VehicleScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const vehicle = useGarage((s) => s.vehicles.find((v) => v.id === id) ?? null);
  const pending = useGarageSync((s) => (id ? s.pendingIds.includes(id) : false));
  const syncStatus = useGarageSync((s) => s.status);
  const [name, setName] = useState(vehicle?.name ?? "");

  useEffect(() => setName(vehicle?.name ?? ""), [vehicle?.name]);

  const header = <Stack.Screen options={{ headerShown: true, title: t("garage.vehicle.title") }} />;
  if (!id || vehicle === null) {
    return (
      <Screen>
        {header}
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
    <Screen>
      {header}
      <Label variant="title">{vehicle.name ?? t("garage.unnamed")}</Label>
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
          title={t("garage.vehicle.save")}
          disabled={(name.trim() || null) === vehicle.name}
          onPress={() => garageStore.getState().renameVehicle(id, name)}
        />
      </Card>

      {BACKEND_CONFIGURED && (
        <Card>
          <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
            <View style={{ flex: 1 }}>
              <Label>{t("garage.vehicle.shareVin")}</Label>
              <Label variant="caption" muted>
                {canShareVin ? t("garage.vehicle.shareVinHint") : t("garage.vehicle.shareVinNoVin")}
              </Label>
            </View>
            <Switch
              accessibilityLabel={t("garage.vehicle.shareVin")}
              value={vehicle.shareVin === true}
              disabled={!canShareVin && vehicle.shareVin !== true}
              onValueChange={(on) => garageStore.getState().setShareVin(id, on)}
            />
          </View>
          {!canShareVin && vehicle.vinMasked !== null && vehicle.shareVin !== false && (
            <Button
              title={t("garage.vehicle.clearServerVin")}
              onPress={() => garageStore.getState().setShareVin(id, false)}
            />
          )}
        </Card>
      )}

      <Button title={t("garage.vehicle.remove")} onPress={confirmRemove} />
    </Screen>
  );
}
