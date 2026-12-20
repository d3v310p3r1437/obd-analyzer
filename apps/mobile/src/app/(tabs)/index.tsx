import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { GarageSyncCard } from "../../components/GarageSyncCard";
import { Badge, Button, Card, Icon, Label, ListRow, Screen, SectionTitle } from "../../components/ui";
import { useConnection } from "../../connection";
import { useGarage } from "../../store/garage";
import { useTheme } from "../../theme/useTheme";

export default function GarageScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const vehicles = useGarage((s) => s.vehicles);
  const connectedId = useConnection((s) => (s.phase === "connected" ? s.vehicleId : null));

  return (
    <Screen title={t("garage.title")} subtitle={t("garage.subtitle")}>
      {vehicles.length === 0 ? (
        <Card>
          <View style={{ alignItems: "center", gap: theme.spacing.md, paddingVertical: theme.spacing.md }}>
            <View
              style={{
                width: 72,
                height: 72,
                borderRadius: 36,
                backgroundColor: theme.colors.primarySoft,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="car-sport" size={36} color={theme.colors.primary} />
            </View>
            <Label variant="heading" style={{ textAlign: "center" }}>
              {t("garage.emptyTitle")}
            </Label>
            <Label muted style={{ textAlign: "center" }}>
              {t("garage.empty")}
            </Label>
          </View>
          <Button title={t("garage.connect")} icon="bluetooth" onPress={() => router.push("/connect")} />
        </Card>
      ) : (
        <Card padded={false}>
          {vehicles.map((v, i) => (
            <ListRow
              key={v.id}
              divider={i > 0}
              icon="car-sport"
              title={v.name ?? t("garage.unnamed")}
              subtitle={v.vinMasked ?? t("garage.noVin")}
              accessibilityLabel={`${v.name ?? t("garage.unnamed")}, ${t("garage.details")}`}
              value={
                v.id === connectedId ? (
                  <Badge tone="success" icon="link" text={t("garage.connected")} />
                ) : undefined
              }
              onPress={() => router.push({ pathname: "/garage/[id]", params: { id: v.id } })}
            />
          ))}
        </Card>
      )}
      <GarageSyncCard />

      <SectionTitle>{t("garage.devicesSection")}</SectionTitle>
      <Card padded={false}>
        <ListRow
          icon="hardware-chip-outline"
          title={t("devices.open")}
          subtitle={t("devices.openHint")}
          onPress={() => router.push("/devices")}
        />
      </Card>
    </Screen>
  );
}
