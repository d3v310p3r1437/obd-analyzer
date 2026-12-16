import { HYBRID_DEMO_READINGS, analyzeHybridBattery, type HybridDemoId } from "@obda/core";
import { router } from "expo-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { Button, Card, Label, Screen, Segmented } from "../components/ui";
import { useConnection } from "../connection";
import {
  blockBars,
  deltaLabel,
  hybridBandLevel,
  hybridFindingText,
  hybridSeverityLevel,
} from "../hybrid/format";
import type { Translate } from "../report/render-html";
import { severityColor } from "../theme/tokens";
import { useTheme } from "../theme/useTheme";

const DEMO_IDS: HybridDemoId[] = ["healthy", "one_weak_block", "worn_under_load"];

/**
 * Hybrid battery analysis (P2-04): block voltages, balance, resistance, temperature and a
 * heuristic health index. Reading from a vehicle needs a verified profile (P2-03); until then the
 * screen shows clearly labelled demo data.
 */
export default function HybridBatteryScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const phase = useConnection((s) => s.phase);
  const [demo, setDemo] = useState<HybridDemoId>("one_weak_block");
  const analysis = useMemo(() => analyzeHybridBattery(HYBRID_DEMO_READINGS[demo]), [demo]);
  const tr = ((key, options) => t(key, options)) as Translate;
  const bandColor = severityColor(hybridBandLevel(analysis.band), theme.scheme);
  const stats = analysis.stats;

  return (
    <Screen>
      <Label variant="title">{t("hybrid.title")}</Label>
      <Label>{t("hybrid.intro")}</Label>

      <Card>
        <Label variant="heading">{t("hybrid.vehicleTitle")}</Label>
        <Label muted>{t(phase === "connected" ? "hybrid.noProfile" : "hybrid.notConnected")}</Label>
      </Card>

      <Card>
        <Label variant="heading">{t("hybrid.demoTitle")}</Label>
        <Label variant="caption" muted>
          {t("hybrid.demoNote")}
        </Label>
        <Segmented<HybridDemoId>
          value={demo}
          options={DEMO_IDS.map((id) => ({ value: id, label: t(`hybrid.demo.${id}`) }))}
          onChange={setDemo}
        />
      </Card>

      <Card>
        <View style={{ borderLeftWidth: 6, borderLeftColor: bandColor, paddingLeft: theme.spacing.md }}>
          <Label variant="title">
            {analysis.healthPercent === null
              ? t("hybrid.noScore")
              : t("hybrid.healthValue", { percent: analysis.healthPercent })}
          </Label>
          <Label variant="heading">{t(`hybrid.band.${analysis.band}`)}</Label>
        </View>
        <Label variant="caption" muted>
          {t("hybrid.confidence")}: {t(`prepurchase.confidence.${analysis.confidence}`)} ·{" "}
          {t(`hybrid.condition.${analysis.condition}`)}
        </Label>
        <Label variant="caption" muted>
          {t("hybrid.estimateNote")}
        </Label>
      </Card>

      {stats && (
        <Card>
          <Label variant="heading">{t("hybrid.statsTitle")}</Label>
          <Label>{t("hybrid.stats.blocks", { count: stats.count })}</Label>
          <Label>{t("hybrid.stats.total", { value: stats.totalV.toFixed(1) })}</Label>
          <Label>{t("hybrid.stats.range", { min: stats.minV.toFixed(2), max: stats.maxV.toFixed(2) })}</Label>
          <Label>
            {t("hybrid.stats.spread", {
              value: stats.spreadV.toFixed(2),
              limit: analysis.spreadLimits.good.toFixed(2),
            })}
          </Label>
          {analysis.resistance && (
            <Label>
              {t("hybrid.stats.resistance", {
                median: analysis.resistance.medianMohm.toFixed(1),
                max: analysis.resistance.maxMohm.toFixed(1),
              })}
            </Label>
          )}
          {analysis.temperature && (
            <Label>
              {t("hybrid.stats.temperature", {
                min: analysis.temperature.minC.toFixed(1),
                max: analysis.temperature.maxC.toFixed(1),
              })}
            </Label>
          )}
        </Card>
      )}

      <Card>
        <Label variant="heading">{t("hybrid.blocksTitle")}</Label>
        <Label variant="caption" muted>
          {t("hybrid.blocksNote")}
        </Label>
        {blockBars(analysis).map((bar, i) => {
          const block = analysis.blocks[i];
          const color = severityColor(bar.level, theme.scheme);
          return (
            <View
              key={bar.index}
              accessible
              accessibilityLabel={`${t("hybrid.block", { index: bar.index })}: ${bar.label}, ${t(
                `hybrid.blockStatus.${block?.status ?? "invalid"}`,
              )}`}
              style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.sm }}
            >
              <View style={{ width: 28 }}>
                <Label variant="caption">{bar.index}</Label>
              </View>
              <View
                style={{
                  flex: 1,
                  flexDirection: "row",
                  height: 14,
                  backgroundColor: theme.colors.background,
                  borderRadius: theme.radius.sm,
                  overflow: "hidden",
                }}
              >
                <View style={{ flex: bar.fraction, backgroundColor: color }} />
                <View style={{ flex: 1 - bar.fraction }} />
              </View>
              <View style={{ width: 120, alignItems: "flex-end" }}>
                <Label variant="caption">
                  {bar.label} {block ? deltaLabel(block) : ""}
                </Label>
              </View>
            </View>
          );
        })}
      </Card>

      <Card>
        <Label variant="heading">{t("hybrid.findingsTitle")}</Label>
        {analysis.findings.length === 0 && <Label>{t("hybrid.noFindings")}</Label>}
        {analysis.findings.map((f, i) => (
          <View
            key={`${f.id}-${i}`}
            style={{
              borderLeftWidth: 4,
              borderLeftColor: severityColor(hybridSeverityLevel(f.severity), theme.scheme),
              paddingLeft: theme.spacing.sm,
            }}
          >
            <Label variant="caption" muted>
              {t(`prepurchase.severity.${f.severity}`)}
            </Label>
            <Label>{hybridFindingText(f, tr)}</Label>
          </View>
        ))}
      </Card>

      <Card>
        <Label variant="caption" muted>
          {t("hybrid.disclaimer")}
        </Label>
      </Card>

      <Button title={t("connect.done")} onPress={() => router.back()} />
    </Screen>
  );
}
