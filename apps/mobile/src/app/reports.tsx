import { useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { BACKEND_CONFIGURED } from "../auth";
import { Button, Card, Label, Notice, Screen, Toggle } from "../components/ui";
import { confirmAction } from "../platform/confirm";
import { type SavedReport, reportHistory, useReportHistory, useReportSync } from "../report";
import { settingsStore, useSettings } from "../store/settings";
import { useTheme } from "../theme/useTheme";

/**
 * Reports made on this phone (report/history.ts): share the PDF again without reading the car, or delete
 * one. When signed in they are kept in the account too (report/report-sync.ts), unless the user turns it off.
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
      {BACKEND_CONFIGURED && <SyncCard />}
      {reports.map((r) => (
        <ReportRow key={r.id} report={r} includeFullVin={includeFullVin} />
      ))}
    </Screen>
  );
}

function SyncCard() {
  const { t, i18n } = useTranslation();
  const enabled = useSettings((s) => s.reportSync);
  const status = useReportSync((s) => s.status);
  const pending = useReportSync((s) => s.pending);
  const lastSyncedAt = useReportSync((s) => s.lastSyncedAt);

  let line: string;
  if (!enabled) line = t("report.sync.offNote");
  else if (status === "signed_out") line = t("report.sync.signedOut");
  else if (status === "other_account") line = t("report.sync.otherAccount");
  else if (status === "error") line = t("report.sync.error");
  else if (status === "syncing") line = t("report.sync.syncing");
  else if (pending > 0) line = t("report.sync.pending", { count: pending });
  else if (lastSyncedAt !== null)
    line = t("report.sync.synced", { date: new Date(lastSyncedAt).toLocaleString(i18n.language) });
  else line = t("report.sync.notYet");

  return (
    <Card>
      <Toggle
        label={t("report.sync.toggle")}
        value={enabled}
        onValueChange={(on) => settingsStore.getState().setReportSync(on)}
      />
      <Label variant="caption" muted>
        {line}
      </Label>
    </Card>
  );
}

function ReportRow({ report, includeFullVin }: { report: SavedReport; includeFullVin: boolean }) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const sharingId = useReportHistory((s) => s.sharingId);
  const localOnly = useReportSync((s) => s.localOnly[report.id]);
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
    localOnly && BACKEND_CONFIGURED ? t("report.sync.localOnly") : null,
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
