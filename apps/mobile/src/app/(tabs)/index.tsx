import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { Button, Card, Label, Screen } from "../../components/ui";
import { useGarage } from "../../store/garage";

export default function GarageScreen() {
  const { t } = useTranslation();
  const vehicles = useGarage((s) => s.vehicles);

  return (
    <Screen>
      <Label variant="title">{t("garage.title")}</Label>
      {vehicles.length === 0 ? (
        <Label muted>{t("garage.empty")}</Label>
      ) : (
        vehicles.map((v) => (
          <Card key={v.id}>
            <Label variant="heading">{v.name ?? t("garage.unnamed")}</Label>
            <Label variant="caption" muted>
              {v.vinMasked ?? t("garage.noVin")}
            </Label>
          </Card>
        ))
      )}
      <Card>
        <Label variant="heading">{t("devices.open")}</Label>
        <Label variant="caption" muted>
          {t("devices.openHint")}
        </Label>
        <Button title={t("devices.open")} onPress={() => router.push("/devices")} />
      </Card>
    </Screen>
  );
}
