import { PREPURCHASE_AREAS, type PrePurchaseReport } from "@obda/core";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Switch, View } from "react-native";
import { Button, Card, Label, Screen } from "../components/ui";
import { useConnection } from "../connection";
import { hybridFindingText } from "../hybrid/format";
import { prePurchaseStore, usePrePurchase } from "../prepurchase";
import { checkText, findingText, odometerSourceText, severityLevel } from "../prepurchase/format";
import type { Translate } from "../report/render-html";
import { severityColor } from "../theme/tokens";
import { useTheme } from "../theme/useTheme";

/**
 * Pre-purchase check (P2-06): explains what is read, runs the read-only check with progress,
 * shows score + findings + what could not be checked, and creates the PDF report.
 */
export default function PrePurchaseScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const phase = useConnection((s) => s.phase);
  const warning = useConnection((s) => s.warning);
  const status = usePrePurchase((s) => s.status);
  const step = usePrePurchase((s) => s.step);
  const error = usePrePurchase((s) => s.error);
  const result = usePrePurchase((s) => s.result);
  const reportStatus = usePrePurchase((s) => s.reportStatus);
  const [includeFullVin, setIncludeFullVin] = useState(false);
  const tr = ((key, options) => t(key, options)) as Translate;

  // Leaving the screen stops a running check (no requests keep going in the background).
  useEffect(() => () => prePurchaseStore.getState().cancel(), []);

  const connected = phase === "connected" && warning === null;

  return (
    <Screen>
      <Label variant="title">{t("prepurchase.title")}</Label>
      <Label>{t("prepurchase.intro")}</Label>
      <Card>
        <Label variant="caption" muted>
          {t("prepurchase.disclaimer")}
        </Label>
      </Card>

      {status !== "done" && (
        <Card>
          <Label variant="heading">{t("prepurchase.whatIsChecked")}</Label>
          {PREPURCHASE_AREAS.map((area) => (
            <View key={area}>
              <Label>• {t(`prepurchase.areas.${area}`)}</Label>
              <Label variant="caption" muted>
                {t(`prepurchase.areaHelp.${area}`)}
              </Label>
            </View>
          ))}
        </Card>
      )}

      {!connected && (
        <Card>
          <Label muted>{t("prepurchase.errors.not_connected")}</Label>
          <Button title={t("diagnostics.connect")} onPress={() => router.push("/connect")} />
        </Card>
      )}

      {connected && status === "running" && (
        <Card>
          <ActivityIndicator color={theme.colors.primary} />
          <Label>{t("prepurchase.running")}</Label>
          {step && (
            <Label variant="caption" muted>
              {t(`prepurchase.steps.${step}`)}
            </Label>
          )}
          <Button title={t("prepurchase.cancel")} onPress={() => prePurchaseStore.getState().cancel()} />
        </Card>
      )}

      {connected && status !== "running" && (
        <>
          {status !== "done" && (
            <Label variant="caption" muted>
              {t("prepurchase.parkedNote")}
            </Label>
          )}
          <Button
            title={t(status === "done" ? "prepurchase.again" : "prepurchase.start")}
            onPress={() => void prePurchaseStore.getState().run()}
          />
        </>
      )}

      {error && (
        <Card>
          <Label>{t(`prepurchase.errors.${error}`)}</Label>
        </Card>
      )}

      {status === "done" && result && <Result result={result} t={tr} />}

      {status === "done" && result && (
        <Card>
          <Label variant="heading">{t("prepurchase.report")}</Label>
          <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
            <View style={{ flex: 1 }}>
              <Label variant="caption">{t("report.includeFullVin")}</Label>
            </View>
            <Switch
              value={includeFullVin}
              onValueChange={setIncludeFullVin}
              disabled={reportStatus === "generating"}
            />
          </View>
          <Button
            title={t(reportStatus === "generating" ? "prepurchase.reportGenerating" : "prepurchase.report")}
            disabled={reportStatus === "generating"}
            onPress={() => void prePurchaseStore.getState().generateReport({ includeFullVin })}
          />
          {reportStatus === "done" && (
            <Label variant="caption" muted>
              {t("prepurchase.reportDone")}
            </Label>
          )}
          {reportStatus === "error" && (
            <Label variant="caption" muted>
              {t("prepurchase.reportFailed")}
            </Label>
          )}
        </Card>
      )}

      <Button title={t("connect.done")} onPress={() => router.back()} />
    </Screen>
  );
}

function Result({ result, t }: { result: PrePurchaseReport; t: Translate }) {
  const theme = useTheme();
  const a = result.assessment;
  return (
    <>
      <Card>
        <Label variant="title">{t("prepurchase.scoreValue", { score: a.score })}</Label>
        <Label variant="heading">{t(`prepurchase.band.${a.band}`)}</Label>
        <Label variant="caption" muted>
          {t("prepurchase.confidence.label")}: {t(`prepurchase.confidence.${a.confidence}`)} ·{" "}
          {t("prepurchase.coverage", { percent: Math.round(a.coverage * 100) })}
        </Label>
        <Label variant="caption" muted>
          {t("prepurchase.estimateNote")}
        </Label>
      </Card>

      <Card>
        <Label variant="heading">{t("prepurchase.findingsTitle")}</Label>
        {a.findings.length === 0 && <Label>{t("prepurchase.noFindings")}</Label>}
        {a.findings.map((f, i) => (
          <View
            key={`${f.id}-${i}`}
            style={{
              borderLeftWidth: 4,
              borderLeftColor: severityColor(severityLevel(f.severity), theme.scheme),
              paddingLeft: theme.spacing.sm,
            }}
          >
            <Label variant="caption" muted>
              {t(`prepurchase.severity.${f.severity}`)}
            </Label>
            <Label>{findingText(f, t)}</Label>
          </View>
        ))}
      </Card>

      <Card>
        <Label variant="heading">{t("prepurchase.checksTitle")}</Label>
        {a.checks.map((c) => (
          <View key={c.area}>
            <Label>{t(`prepurchase.areas.${c.area}`)}</Label>
            <Label variant="caption" muted>
              {checkText(c, t)}
            </Label>
          </View>
        ))}
      </Card>

      {result.odometers.length > 0 && (
        <Card>
          <Label variant="heading">{t("prepurchase.odometerTitle")}</Label>
          {result.odometers.map((o) => (
            <Label key={`${o.ecu}-${o.source}`}>
              {o.ecu} — {odometerSourceText(o.source, t)}: {Math.round(o.km)} km
              {o.verified ? "" : ` ${t("prepurchase.unverified")}`}
            </Label>
          ))}
        </Card>
      )}

      {result.hybridBattery && (
        <Card>
          <Label variant="heading">{t("hybrid.title")}</Label>
          <Label>
            {result.hybridBattery.healthPercent === null
              ? t("hybrid.noScore")
              : t("hybrid.healthValue", { percent: result.hybridBattery.healthPercent })}{" "}
            · {t(`hybrid.band.${result.hybridBattery.band}`)}
          </Label>
          {result.hybridBattery.findings
            .filter((f) => f.severity !== "info")
            .map((f, i) => (
              <Label key={`${f.id}-${i}`} variant="caption" muted>
                {hybridFindingText(f, t)}
              </Label>
            ))}
        </Card>
      )}

      {result.errors.length > 0 && (
        <Label variant="caption" muted>
          {t("prepurchase.stepErrors", { count: result.errors.length })}
        </Label>
      )}
    </>
  );
}
