import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Switch, View } from "react-native";
import { reportStore, useReport } from "../report";
import { useTheme } from "../theme/useTheme";
import { Button, Card, Label } from "./ui";

export function ReportCard() {
  const { t } = useTranslation();
  const theme = useTheme();
  const [includeFullVin, setIncludeFullVin] = useState(false);
  const status = useReport((s) => s.status);
  const error = useReport((s) => s.error);
  const busy = status === "generating";

  return (
    <Card>
      <Label variant="heading">{t("report.title")}</Label>
      <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
        <View style={{ flex: 1 }}>
          <Label variant="caption">{t("report.includeFullVin")}</Label>
        </View>
        <Switch value={includeFullVin} onValueChange={setIncludeFullVin} disabled={busy} />
      </View>
      <Button
        title={busy ? t("report.generating") : t("report.generate")}
        disabled={busy}
        onPress={() => void reportStore.getState().generate({ includeFullVin })}
      />
      {status === "done" && (
        <Label variant="caption" muted>
          {t("report.done")}
        </Label>
      )}
      {error && (
        <Label variant="caption" muted>
          {t(`report.errors.${error}`)}
        </Label>
      )}
    </Card>
  );
}
