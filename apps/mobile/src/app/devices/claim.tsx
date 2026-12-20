import { router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, View } from "react-native";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { ChoiceRow, ErrorCard, Field, NotConfiguredCard, SignInCard } from "../../components/telematics-ui";
import { Button, Card, Label, Screen } from "../../components/ui";
import { devicesStore, formatClaimCodeInput, useDevices, vehicleLabel } from "../../telematics";
import { useTheme } from "../../theme/useTheme";

/**
 * Links a T2 device to one of the user's vehicles with the ID and one-time code printed on its label
 * (docs/specs/device-provisioning.md §3). Location collection is an explicit choice (SECURITY.md §6):
 * nothing is preselected and the form cannot be sent until the user chose.
 */
export default function ClaimDeviceScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const session = useSession((s) => s.status);
  const list = useDevices((s) => s.list);
  const claim = useDevices((s) => s.claim);
  const action = useDevices((s) => s.action);
  const [deviceId, setDeviceId] = useState("");
  const [claimCode, setClaimCode] = useState("");
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [newVehicle, setNewVehicle] = useState("");
  const [consent, setConsent] = useState<boolean | null>(null);

  useEffect(() => {
    devicesStore.getState().resetClaim();
    if (BACKEND_CONFIGURED && session === "signed_in") void devicesStore.getState().loadList();
  }, [session]);

  if (!BACKEND_CONFIGURED) {
    return (
      <Screen title={t("devices.claim.title")} back="back">
        <NotConfiguredCard />
      </Screen>
    );
  }
  if (session !== "signed_in") {
    return (
      <Screen title={t("devices.claim.title")} back="back">
        <SignInCard text={t("devices.signInNeeded")} />
      </Screen>
    );
  }

  if (claim.status === "done" && claim.claimedId !== null) {
    const id = claim.claimedId;
    return (
      <Screen title={t("devices.claim.title")} back="back">
        <Card>
          <Label variant="heading">{t("devices.claim.done")}</Label>
          <Label muted>{id}</Label>
        </Card>
        <Button
          title={t("devices.claim.openDevice")}
          onPress={() => router.replace({ pathname: "/devices/[id]", params: { id } })}
        />
      </Screen>
    );
  }

  const submitting = claim.status === "submitting";
  const addVehicle = async () => {
    const id = await devicesStore.getState().createVehicle(newVehicle);
    if (id !== null) {
      setVehicleId(id);
      setNewVehicle("");
    }
  };

  return (
    <Screen title={t("devices.claim.title")} back="back">
      <Label muted>{t("devices.claim.intro")}</Label>

      <Card>
        <Field
          label={t("devices.claim.deviceId")}
          placeholder={t("devices.claim.deviceIdHint")}
          value={deviceId}
          onChangeText={setDeviceId}
          autoCapitalize="characters"
          maxLength={64}
          editable={!submitting}
        />
        <Field
          label={t("devices.claim.code")}
          placeholder={t("devices.claim.codeHint")}
          value={claimCode}
          onChangeText={(v) => setClaimCode(formatClaimCodeInput(v))}
          autoCapitalize="characters"
          maxLength={14}
          editable={!submitting}
        />
      </Card>

      <Card>
        <Label variant="heading">{t("devices.claim.vehicle")}</Label>
        {list.status === "loading" && list.vehicles.length === 0 && (
          <ActivityIndicator color={theme.colors.primary} />
        )}
        {list.status === "ready" && list.vehicles.length === 0 && (
          <Label muted>{t("devices.claim.noVehicles")}</Label>
        )}
        {list.vehicles.map((v) => (
          <ChoiceRow
            key={v.id}
            label={vehicleLabel(v) ?? t("garage.unnamed")}
            selected={vehicleId === v.id}
            disabled={submitting}
            onPress={() => setVehicleId(v.id)}
          />
        ))}
        <Field
          label={t("devices.claim.newVehicle")}
          placeholder={t("devices.claim.newVehicleHint")}
          value={newVehicle}
          onChangeText={setNewVehicle}
          maxLength={80}
          editable={!submitting && !action.busy}
        />
        <Button
          variant="secondary"
          icon="add"
          title={t("devices.claim.addVehicle")}
          disabled={submitting || action.busy || newVehicle.trim().length === 0}
          onPress={() => void addVehicle()}
        />
        <Label variant="caption" muted>
          {t("devices.claim.vehicleNote")}
        </Label>
        {action.error && <ErrorCard>{t(`devices.error.${action.error}`)}</ErrorCard>}
      </Card>

      <Card>
        <Label variant="heading">{t("devices.claim.consentTitle")}</Label>
        <Label muted>{t("devices.claim.consentText")}</Label>
        <View style={{ gap: theme.spacing.sm }}>
          <ChoiceRow
            label={t("devices.claim.consentYes")}
            selected={consent === true}
            disabled={submitting}
            onPress={() => setConsent(true)}
          />
          <ChoiceRow
            label={t("devices.claim.consentNo")}
            selected={consent === false}
            disabled={submitting}
            onPress={() => setConsent(false)}
          />
        </View>
      </Card>

      {claim.error && <ErrorCard>{t(`devices.claim.error.${claim.error}`)}</ErrorCard>}
      {submitting ? (
        <View style={{ alignItems: "center", gap: theme.spacing.sm }}>
          <ActivityIndicator color={theme.colors.primary} />
          <Label muted>{t("devices.claim.submitting")}</Label>
        </View>
      ) : (
        <Button
          title={t("devices.claim.submit")}
          disabled={consent === null}
          onPress={() =>
            void devicesStore
              .getState()
              .claimDevice({ deviceId, claimCode, vehicleId, locationConsent: consent })
          }
        />
      )}

      <Button
        variant="outline"
        icon="bluetooth"
        title={t("devices.claim.ble")}
        onPress={() => router.push("/devices/provision")}
      />
    </Screen>
  );
}
