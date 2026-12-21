import { router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, View } from "react-native";
import { Button, Card, Icon, Label, Notice, Screen, Toggle } from "../components/ui";
import { LIVE_WRITES_ENABLED } from "../config";
import { useConnection } from "../connection";
import { dtcStore, useDtcs } from "../dtc";
import { useTheme } from "../theme/useTheme";

/**
 * Clear-DTC flow: consequences -> acknowledgement -> second confirmation -> core clearDtcs,
 * which re-checks engine off / vehicle stopped and the live-write permission itself.
 */
export default function ClearDtcsScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const [acknowledged, setAcknowledged] = useState(false);
  const [step, setStep] = useState<"explain" | "confirm">("explain");
  const status = useDtcs((s) => s.clearStatus);
  const refusal = useDtcs((s) => s.clearRefusal);
  const results = useDtcs((s) => s.clearResults);
  const transportKind = useConnection((s) => s.transportKind);
  const writesAllowed = LIVE_WRITES_ENABLED || transportKind === "simulator";

  useEffect(() => {
    dtcStore.getState().resetClear();
    return () => dtcStore.getState().resetClear();
  }, []);

  if (status === "clearing") {
    return (
      <Screen title={t("clear.title")}>
        <Card>
          <ActivityIndicator color={theme.colors.primary} />
          <Label muted style={{ textAlign: "center" }}>
            {t("clear.clearing")}
          </Label>
        </Card>
      </Screen>
    );
  }

  if (status === "done") {
    return (
      <Screen title={t("clear.title")} back="close">
        <Notice tone="success">{t("clear.done")}</Notice>
        <Card>
          {results.map((r) => (
            <Label key={r.ecu} variant="caption" muted>
              {r.ecu}:{" "}
              {r.cleared
                ? t("clear.ecuCleared")
                : `${t("clear.ecuRefused")}${r.negativeResponse !== undefined ? ` (NRC 0x${r.negativeResponse.toString(16).toUpperCase()})` : ""}`}
            </Label>
          ))}
        </Card>
        <Button title={t("connect.done")} onPress={() => router.back()} />
      </Screen>
    );
  }

  return (
    <Screen title={t("clear.title")} subtitle={t("clear.intro")} back="close">
      <Card>
        {(["fault", "readiness", "freezeFrame", "permanent"] as const).map((k) => (
          <View key={k} style={{ flexDirection: "row", gap: theme.spacing.sm }}>
            <Icon name="alert-circle-outline" size={18} color={theme.colors.warning} />
            <Label style={{ flex: 1 }}>{t(`clear.consequences.${k}`)}</Label>
          </View>
        ))}
      </Card>
      <Notice tone="info">{t("clear.conditions")}</Notice>

      {!writesAllowed && <Notice tone="warning">{t("clear.liveDisabled")}</Notice>}
      {status === "refused" && refusal && <Notice tone="danger">{t(`clear.refusals.${refusal}`)}</Notice>}
      {status === "error" && <Notice tone="danger">{t("clear.error")}</Notice>}

      {step === "explain" ? (
        <>
          <Card>
            <Toggle
              label={t("clear.acknowledge")}
              value={acknowledged}
              onValueChange={setAcknowledged}
              disabled={!writesAllowed}
            />
          </Card>
          <Button
            title={t("clear.next")}
            disabled={!acknowledged || !writesAllowed}
            onPress={() => setStep("confirm")}
          />
        </>
      ) : (
        <Card>
          <Label variant="heading">{t("clear.confirmTitle")}</Label>
          <Label>{t("clear.confirmBody")}</Label>
          <Button
            variant="danger"
            icon="trash-outline"
            title={t("clear.confirm")}
            onPress={() => void dtcStore.getState().clear({ userConfirmed: acknowledged })}
          />
          <Button variant="outline" title={t("clear.cancel")} onPress={() => router.back()} />
        </Card>
      )}
    </Screen>
  );
}
