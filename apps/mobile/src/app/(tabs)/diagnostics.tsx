import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { DtcList } from "../../components/DtcList";
import { ReportCard } from "../../components/ReportCard";
import {
  Badge,
  Button,
  Card,
  Icon,
  InfoRow,
  Label,
  ListRow,
  Notice,
  Screen,
  SectionTitle,
} from "../../components/ui";
import { connectionStore, useConnection } from "../../connection";
import { useGarage } from "../../store/garage";
import { useTheme } from "../../theme/useTheme";

function HybridRow({ divider = false }: { divider?: boolean }) {
  const { t } = useTranslation();
  return (
    <ListRow
      divider={divider}
      icon="battery-charging-outline"
      title={t("hybrid.title")}
      subtitle={t("hybrid.rowHint")}
      onPress={() => router.push("/hybrid-battery")}
    />
  );
}

export default function DiagnosticsScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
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
      <Screen title={t("diagnostics.title")}>
        <Card>
          <View style={{ flexDirection: "row", gap: theme.spacing.md, alignItems: "center" }}>
            <Icon name="bluetooth-outline" size={28} color={theme.colors.textMuted} />
            <Label variant="heading" style={{ flex: 1 }}>
              {t("diagnostics.notConnectedTitle")}
            </Label>
          </View>
          <Label muted>{t("diagnostics.notConnected")}</Label>
          <Button title={t("diagnostics.connect")} icon="bluetooth" onPress={() => router.push("/connect")} />
        </Card>
        <SectionTitle>{t("diagnostics.toolsSection")}</SectionTitle>
        <Card padded={false}>
          <HybridRow />
        </Card>
      </Screen>
    );
  }

  return (
    <Screen title={t("diagnostics.title")} subtitle={vehicle?.name ?? t("diagnostics.subtitleConnected")}>
      <Card>
        <View style={{ flexDirection: "row", gap: theme.spacing.sm, flexWrap: "wrap" }}>
          <Badge tone="success" icon="link" text={t("diagnostics.connected")} />
          {transportKind === "simulator" && (
            <Badge tone="neutral" icon="flask-outline" text={t("simulator.badge")} />
          )}
        </View>
        <InfoRow
          label={t("diagnostics.adapter")}
          value={`${adapter?.chip ?? ""} ${adapter?.version ?? ""}${adapter?.stn ? ` (${adapter.stn})` : ""}`}
        />
        {protocol && <InfoRow label={t("diagnostics.protocol")} value={protocol.name} />}
        {vehicle && <InfoRow label={t("diagnostics.vin")} value={vehicle.vinMasked ?? t("garage.noVin")} />}
        {ecus.length > 0 && (
          <InfoRow
            label={t("diagnostics.ecus")}
            value={
              <View style={{ gap: 2 }}>
                {ecus.map((e) => (
                  <Label key={e.ecu}>
                    {e.ecu} · {t(`ecuRole.${e.typicalRole ?? "other"}`)}
                  </Label>
                ))}
                <Label variant="caption" muted>
                  {t("diagnostics.roleUnverified")}
                </Label>
              </View>
            }
          />
        )}
      </Card>
      {transportKind === "network" && <Notice tone="warning">{t("simulator.networkWarning")}</Notice>}
      {adapter?.suspectedClone && transportKind !== "simulator" && (
        <Notice tone="warning">{t("diagnostics.cloneWarning")}</Notice>
      )}
      {warning && <Notice tone="warning">{t(`connect.warnings.${warning}`)}</Notice>}

      {!warning && (
        <>
          <SectionTitle>{t("diagnostics.codesSection")}</SectionTitle>
          <DtcList />
          <SectionTitle>{t("diagnostics.toolsSection")}</SectionTitle>
          <ReportCard />
          <Card padded={false}>
            <ListRow
              icon="search-outline"
              title={t("prepurchase.title")}
              subtitle={t("prepurchase.rowHint")}
              onPress={() => router.push("/prepurchase")}
            />
            <HybridRow divider />
          </Card>
        </>
      )}
      {warning && (
        <Card padded={false}>
          <HybridRow />
        </Card>
      )}
      <Button
        variant="outline"
        icon="log-out-outline"
        title={t("diagnostics.disconnect")}
        onPress={() => void connectionStore.getState().disconnect()}
      />
    </Screen>
  );
}
