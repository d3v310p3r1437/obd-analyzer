import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { Button, Card, Label, Screen } from "../../components/ui";

/**
 * Placeholder for setting a T2 device up over Bluetooth. The BLE provisioning protocol is only a
 * proposal (docs/specs/device-provisioning.md, "Санал: BLE provisioning") and needs the T2 prototype
 * (P3-01/P3-08), so this step has no BLE code yet.
 */
export default function ProvisionScreen() {
  const { t } = useTranslation();
  return (
    <Screen title={t("devices.provision.title")} back="back">
      <Card>
        <Label variant="heading">{t("devices.provision.needsHardware")}</Label>
        <Label>{t("devices.provision.text")}</Label>
        <Label muted>{t("devices.provision.now")}</Label>
      </Card>
      <Button title={t("devices.provision.back")} onPress={() => router.back()} />
    </Screen>
  );
}
