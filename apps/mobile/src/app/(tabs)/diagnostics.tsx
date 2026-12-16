import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { DtcList } from "../../components/DtcList";
import { ReportCard } from "../../components/ReportCard";
import { Button, Card, Label, Screen } from "../../components/ui";
import { connectionStore, useConnection } from "../../connection";
import { useGarage } from "../../store/garage";

export default function DiagnosticsScreen() {
  const { t } = useTranslation();
  const phase = useConnection((s) => s.phase);
  const adapter = useConnection((s) => s.adapter);
  const protocol = useConnection((s) => s.protocol);
  const ecus = useConnection((s) => s.ecus);
  const warning = useConnection((s) => s.warning);
  const vehicleId = useConnection((s) => s.vehicleId);
  const transportKind = useConnection((s) => s.transportKind);
  const vehicle = useGarage((s) => s.vehicles.find((v) => v.id === vehicleId));

  if (phase !== "connected") {
    return (
      <Screen>
        <Label variant="title">{t("diagnostics.title")}</Label>
        <Card>
          <Label muted>{t("diagnostics.notConnected")}</Label>
          <Button title={t("diagnostics.connect")} onPress={() => router.push("/connect")} />
        </Card>
        <Card>
          <Label variant="heading">{t("hybrid.title")}</Label>
          <Label variant="caption" muted>
            {t("hybrid.intro")}
          </Label>
          <Button title={t("hybrid.open")} onPress={() => router.push("/hybrid-battery")} />
        </Card>
      </Screen>
    );
  }

  return (
    <Screen>
      <Label variant="title">{t("diagnostics.title")}</Label>
      <Card>
        <Label variant="heading">{t("diagnostics.adapter")}</Label>
        <Label>
          {adapter?.chip} {adapter?.version}
          {adapter?.stn ? ` (${adapter.stn})` : ""}
        </Label>
        {transportKind === "simulator" && <Label variant="caption">{t("simulator.badge")}</Label>}
        {transportKind === "network" && (
          <Label variant="caption" muted>
            {t("simulator.networkWarning")}
          </Label>
        )}
        {adapter?.suspectedClone && transportKind !== "simulator" && (
          <Label variant="caption" muted>
            {t("diagnostics.cloneWarning")}
          </Label>
        )}
      </Card>
      {warning && (
        <Card>
          <Label muted>{t(`connect.warnings.${warning}`)}</Label>
        </Card>
      )}
      {protocol && (
        <Card>
          <Label variant="heading">{t("diagnostics.protocol")}</Label>
          <Label>{protocol.name}</Label>
        </Card>
      )}
      {vehicle && (
        <Card>
          <Label variant="heading">{t("diagnostics.vin")}</Label>
          <Label>{vehicle.vinMasked ?? t("garage.noVin")}</Label>
        </Card>
      )}
      {ecus.length > 0 && (
        <Card>
          <Label variant="heading">{t("diagnostics.ecus")}</Label>
          {ecus.map((e) => (
            <Label key={e.ecu}>
              {e.ecu} — {t(`ecuRole.${e.typicalRole ?? "other"}`)}{" "}
              <Label variant="caption" muted>
                {t("diagnostics.roleUnverified")}
              </Label>
            </Label>
          ))}
        </Card>
      )}
      {!warning && <DtcList />}
      {!warning && <ReportCard />}
      {!warning && (
        <Card>
          <Label variant="heading">{t("prepurchase.title")}</Label>
          <Label variant="caption" muted>
            {t("prepurchase.intro")}
          </Label>
          <Button title={t("prepurchase.open")} onPress={() => router.push("/prepurchase")} />
        </Card>
      )}
      <Card>
        <Label variant="heading">{t("hybrid.title")}</Label>
        <Label variant="caption" muted>
          {t("hybrid.intro")}
        </Label>
        <Button title={t("hybrid.open")} onPress={() => router.push("/hybrid-battery")} />
      </Card>
      <Button
        title={t("diagnostics.disconnect")}
        onPress={() => void connectionStore.getState().disconnect()}
      />
    </Screen>
  );
}
