import { router, Stack, useLocalSearchParams } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { Button, Card, Label, Screen } from "../../components/ui";
import { localized } from "../../dtc/dtc-store";
import { dtcKb, useDtcs } from "../../dtc";
import { severityColor } from "../../theme/tokens";
import { useTheme } from "../../theme/useTheme";

function formatValue(value: unknown, unit: string): string {
  if (value === null) return "—";
  if (typeof value === "number") return `${Math.round(value * 100) / 100} ${unit}`;
  return String(value);
}

/** Null for malformed codes (e.g. a bad deep link). */
function safeLookup(code: string): ReturnType<typeof dtcKb.lookup> | null {
  try {
    return dtcKb.lookup(code);
  } catch {
    return null;
  }
}

export default function DtcDetailScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { code } = useLocalSearchParams<{ code: string }>();
  const allFrames = useDtcs((s) => s.freezeFrames);
  const frames = allFrames.filter((f) => f.dtc === code);
  if (!code) return null;

  const info = safeLookup(code);
  const lang = i18n.language;

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, title: code }} />
      <Label variant="title">{code}</Label>
      {info && (
        <Button
          title={t("dtc.aiExplain")}
          onPress={() => router.push({ pathname: "/ai/[code]", params: { code } })}
        />
      )}

      {info && !info.known && (
        <Card>
          <Label>{t("dtc.unknown")}</Label>
          <Label variant="caption" muted>
            {t(`dtc.system.${info.system}`)}
          </Label>
          {info.scope === "manufacturer" && <Label muted>{t("dtc.manufacturerCode")}</Label>}
        </Card>
      )}

      {info?.known && (
        <>
          <View
            style={{
              borderLeftWidth: 6,
              borderLeftColor: severityColor(info.severity, theme.scheme),
              paddingLeft: theme.spacing.md,
            }}
          >
            <Label variant="heading">{localized(info.title, lang)}</Label>
            <Label variant="caption" muted>
              {t(`severity.${info.severity}`)} · {t(`dtc.driveOk.${info.drive_ok}`)} ·{" "}
              {t(`dtc.system.${info.system}`)}
            </Label>
          </View>

          {info.professional_required && (
            <Card>
              <Label variant="heading">{t("dtc.professional")}</Label>
            </Card>
          )}

          <Label>{localized(info.description, lang)}</Label>

          <Card>
            <Label variant="heading">{t("dtc.causes")}</Label>
            {info.common_causes.map((c, i) => (
              <Label key={i}>
                • {localized(c.text, lang)}{" "}
                <Label variant="caption" muted>
                  ({t(`dtc.likelihood.${c.likelihood}`)})
                </Label>
              </Label>
            ))}
          </Card>

          <Card>
            <Label variant="heading">{t("dtc.checks")}</Label>
            {info.checks.map((c, i) => (
              <View key={i} style={{ gap: 2 }}>
                <Label>
                  {i + 1}. {localized(c.step, lang)}
                </Label>
                <Label variant="caption" muted>
                  {t(`dtc.difficulty.${c.difficulty}`)}
                  {c.tools.length > 0 ? ` · ${t("dtc.tools")}: ${c.tools.join(", ")}` : ""}
                </Label>
              </View>
            ))}
          </Card>

          {info.review.status === "draft" && (
            <Label variant="caption" muted>
              {t("dtc.draft")}
            </Label>
          )}
        </>
      )}

      {frames.map((f) => (
        <Card key={`${f.ecu}-${f.frame}`}>
          <Label variant="heading">{t("dtc.freezeFrame")}</Label>
          <Label variant="caption" muted>
            {f.ecu}
          </Label>
          {f.pids.map((p) => (
            <Label key={p.pid}>
              {localized(p.name, lang)}: {p.fields.map((fl) => formatValue(fl.value, fl.unit)).join(", ")}
            </Label>
          ))}
        </Card>
      ))}
    </Screen>
  );
}
