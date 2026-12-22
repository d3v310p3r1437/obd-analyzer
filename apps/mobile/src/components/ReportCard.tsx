import { router } from "expo-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { reportStore, useReport, useReportHistory } from "../report";
import { Button, Card, Icon, Label, Notice, Toggle } from "./ui";
import { useTheme } from "../theme/useTheme";
import { View } from "react-native";

export function ReportCard() {
  const { t } = useTranslation();
  const theme = useTheme();
  const [includeFullVin, setIncludeFullVin] = useState(false);
  const status = useReport((s) => s.status);
  const error = useReport((s) => s.error);
  const busy = status === "generating";
  const saved = useReportHistory((s) => s.reports.length);

  return (
    <Card>
      <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
        <Icon name="document-text-outline" size={24} color={theme.colors.primary} />
        <Label variant="heading" style={{ flex: 1 }}>
          {t("report.title")}
        </Label>
      </View>
      <Toggle
        label={t("report.includeFullVin")}
        value={includeFullVin}
        onValueChange={setIncludeFullVin}
        disabled={busy}
      />
      <Button
        variant="secondary"
        icon="download-outline"
        title={busy ? t("report.generating") : t("report.generate")}
        loading={busy}
        onPress={() => void reportStore.getState().generate({ includeFullVin })}
      />
      {status === "done" && <Notice tone="success">{t("report.done")}</Notice>}
      {error && <Notice tone="danger">{t(`report.errors.${error}`)}</Notice>}
      <Button
        variant="outline"
        icon="folder-open-outline"
        title={saved > 0 ? t("report.history.openCount", { count: saved }) : t("report.history.open")}
        onPress={() => router.push("/reports")}
      />
    </Card>
  );
}
