import { useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { Button, Card, Label, Notice, Screen, Toggle } from "../components/ui";
import { confirmAction } from "../platform/confirm";
import { type SavedReport, reportHistory, useReportHistory } from "../report";
import { useTheme } from "../theme/useTheme";

/**
 * Reports made on this phone (report/history.ts): share the PDF again without reading the car, or delete
 * one. The list stays on the device.
 */
export default function ReportsScreen() {
  const { t } = useTranslation();
  const reports = useReportHistory((s) => s.reports);
  const hydrated = useReportHistory((s) => s.hydrated);
  const error = useReportHistory((s) => s.error);
  const [includeFullVin, setIncludeFullVin] = useState(false);

  return (
    <Screen title={t("report.history.title")} subtitle={t("report.history.intro")} back="back">
      {hydrated && reports.length === 0 && (
        <Card>
          <Label muted>{t("report.history.empty")}</Label>
        </Card>
      )}
      {reports.length > 0 && (
        <Toggle label={t("report.includeFullVin")} value={includeFullVin} onValueChange={setIncludeFullVin} />
      )}
      {error && <Notice tone="danger">{t(`report.history.errors.${error}`)}</Notice>}
      {reports.map((r) => (
        <ReportRow key={r.id} report={r} includeFullVin={includeFullVin} />
      ))}
    </Screen>
  );
}

function ReportRow({ report, includeFullVin }: { report: SavedReport; includeFullVin: boolean }) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const sharingId = useReportHistory((s) => s.sharingId);
  const { model } = report;
  const { summary } = model;

  const confirmDelete = () =>
    confirmAction({
      title: t("report.history.deleteTitle"),
      message: t("report.history.deleteBody"),
      cancelLabel: t("report.history.cancel"),
      confirmLabel: t("report.history.delete"),
      destructive: true,
      onConfirm: () => void reportHistory.getState().remove(report.id),
    });

  const facts = [
    t("report.history.codes", { count: summary.totalCodes }),
    summary.mil === true ? t("report.history.milOn") : null,
    model.prePurchase ? t("report.history.prePurchase") : null,
    model.vin?.masked ?? null,
  ].filter((x): x is string => x !== null);

  return (
    <Card>
      <Label variant="heading">{new Date(model.generatedAt).toLocaleString(i18n.language)}</Label>
      <Label variant="caption" muted>
        {model.vehicleName ?? t("report.history.unknownVehicle")}
      </Label>
      <Label variant="caption">{facts.join(" · ")}</Label>
      <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
        <View style={{ flex: 2 }}>
          <Button
            variant="secondary"
            icon="share-outline"
            title={t("report.history.share")}
            loading={sharingId === report.id}
            disabled={sharingId !== null}
            onPress={() => void reportHistory.getState().share(report.id, { includeFullVin })}
          />
        </View>
        <View style={{ flex: 1 }}>
          <Button
            variant="outline"
            icon="trash-outline"
            title={t("report.history.delete")}
            onPress={confirmDelete}
          />
        </View>
      </View>
    </Card>
  );
}
