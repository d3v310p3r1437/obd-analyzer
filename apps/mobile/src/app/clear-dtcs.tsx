import { router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Switch, View } from "react-native";
import { Button, Card, Label, Screen } from "../components/ui";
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
      <Screen>
        <ActivityIndicator color={theme.colors.primary} />
        <Label muted>{t("clear.clearing")}</Label>
      </Screen>
    );
  }

  if (status === "done") {
    return (
      <Screen>
        <Label variant="title">{t("clear.title")}</Label>
        <Card>
          <Label>{t("clear.done")}</Label>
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
    <Screen>
      <Label variant="title">{t("clear.title")}</Label>
      <Label>{t("clear.intro")}</Label>
      <Card>
        {(["fault", "readiness", "freezeFrame", "permanent"] as const).map((k) => (
          <Label key={k}>• {t(`clear.consequences.${k}`)}</Label>
        ))}
      </Card>
      <Label variant="caption" muted>
        {t("clear.conditions")}
      </Label>

      {!writesAllowed && (
        <Card>
          <Label>{t("clear.liveDisabled")}</Label>
        </Card>
      )}
      {status === "refused" && refusal && (
        <Card>
          <Label>{t(`clear.refusals.${refusal}`)}</Label>
        </Card>
      )}
      {status === "error" && (
        <Card>
          <Label>{t("clear.error")}</Label>
        </Card>
      )}

      {step === "explain" ? (
        <>
          <Card>
            <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
              <View style={{ flex: 1 }}>
                <Label>{t("clear.acknowledge")}</Label>
              </View>
              <Switch value={acknowledged} onValueChange={setAcknowledged} disabled={!writesAllowed} />
            </View>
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
            title={t("clear.confirm")}
            onPress={() => void dtcStore.getState().clear({ userConfirmed: acknowledged })}
          />
          <Button title={t("clear.cancel")} onPress={() => router.back()} />
        </Card>
      )}
    </Screen>
  );
}
