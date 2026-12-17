import { MAX_SYMPTOMS_CHARS } from "@obda/diag-ai";
import { Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Switch, TextInput, View } from "react-native";
import { aiStore, APP_DISCLAIMER_KEY, buildDiagnosisView, useAi } from "../../ai";
import { Button, Card, Label, Screen } from "../../components/ui";
import { useDtcs } from "../../dtc";
import { useTheme } from "../../theme/useTheme";

/**
 * "Код дэлгэрэнгүй/AI" (PLAN §6.5): likely causes with probability, check steps, whether to drive, the
 * mandatory "see a professional" banner for safety systems, sources and a disclaimer. Answers come from
 * the on-device knowledge base unless the backend is configured and the user is signed in.
 */
export default function AiDiagnosisScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { code } = useLocalSearchParams<{ code: string }>();
  const [symptoms, setSymptoms] = useState("");
  const [includeOtherCodes, setIncludeOtherCodes] = useState(true);
  const status = useAi((s) => s.status);
  const error = useAi((s) => s.error);
  const outcome = useAi((s) => s.outcome);
  const sentCodes = useAi((s) => s.sentCodes);
  const sections = useDtcs((s) => s.sections);
  const otherCodes = useMemo(
    () =>
      [...new Set(sections.flatMap((sec) => sec.ecus.flatMap((e) => e.items.map((i) => i.code))))].filter(
        (c) => c !== code,
      ),
    [sections, code],
  );
  const hasOtherCodes = otherCodes.length > 0;

  // Each visit starts fresh; leaving the screen cancels a request in flight.
  useEffect(() => {
    aiStore.getState().reset();
    return () => aiStore.getState().reset();
  }, [code]);

  const view = useMemo(() => (outcome ? buildDiagnosisView(outcome, sentCodes) : null), [outcome, sentCodes]);
  if (!code) return null;

  const loading = status === "loading";
  const run = () => void aiStore.getState().run({ code, includeOtherCodes, symptoms });
  const inputStyle = {
    ...theme.typography.body,
    color: theme.colors.text,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radius.sm,
    padding: theme.spacing.sm,
    backgroundColor: theme.colors.background,
    minHeight: 80,
    textAlignVertical: "top" as const,
  };

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, title: t("ai.title") }} />
      <Label variant="title">
        {t("ai.title")} · {code}
      </Label>
      <Label muted>{t("ai.intro")}</Label>
      <Label variant="caption">{t(APP_DISCLAIMER_KEY)}</Label>

      <Card>
        {hasOtherCodes && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.sm }}>
            <Switch value={includeOtherCodes} onValueChange={setIncludeOtherCodes} disabled={loading} />
            <View style={{ flex: 1 }}>
              <Label>{t("ai.includeOther")}</Label>
              <Label variant="caption" muted>
                {otherCodes.join(", ")}
              </Label>
            </View>
          </View>
        )}
        <Label variant="heading">{t("ai.symptoms")}</Label>
        <TextInput
          accessibilityLabel={t("ai.symptoms")}
          placeholder={t("ai.symptomsHint")}
          placeholderTextColor={theme.colors.textMuted}
          value={symptoms}
          onChangeText={setSymptoms}
          maxLength={MAX_SYMPTOMS_CHARS}
          multiline
          editable={!loading}
          style={inputStyle}
        />
        <Label variant="caption" muted>
          {t("ai.symptomsCount", { count: symptoms.length, max: MAX_SYMPTOMS_CHARS })} · {t("ai.privacy")}
        </Label>
        {loading ? (
          <View style={{ gap: theme.spacing.sm, alignItems: "center" }}>
            <ActivityIndicator color={theme.colors.primary} />
            <Label muted>{t("ai.loading")}</Label>
            <Button title={t("ai.cancel")} onPress={() => aiStore.getState().cancel()} />
          </View>
        ) : (
          <Button title={view ? t("ai.rerun") : t("ai.run")} onPress={run} />
        )}
      </Card>

      {status === "error" && error && (
        <Card>
          <Label>{t(`ai.error.${error}`)}</Label>
        </Card>
      )}

      {view && (
        <>
          {view.professional.required && (
            <View
              accessibilityRole="alert"
              style={{
                borderLeftWidth: 6,
                borderLeftColor: theme.colors.severityCritical,
                paddingLeft: theme.spacing.md,
                gap: theme.spacing.xs,
              }}
            >
              <Label variant="heading">{t("ai.professional.title")}</Label>
              <Label>{t("ai.professional.text")}</Label>
              {view.professional.topics.length > 0 && (
                <Label variant="caption" muted>
                  {view.professional.topics.map((topic) => t(`ai.topics.${topic}`)).join(" · ")}
                </Label>
              )}
            </View>
          )}

          <Card>
            <Label variant="heading">{t("ai.driveOk")}</Label>
            <Label>{t(`dtc.driveOk.${view.driveOk}`)}</Label>
          </Card>

          {view.warnings.length > 0 && (
            <Card>
              <Label variant="heading">{t("ai.warnings")}</Label>
              {view.warnings.map((w) => (
                <Label key={w.id}>⚠ {w.text}</Label>
              ))}
            </Card>
          )}

          <Card>
            <Label variant="heading">{t("ai.summary")}</Label>
            <Label>{view.summary}</Label>
            <Label variant="caption" muted>
              {t(`ai.mode.${view.mode}`)} · {t(`ai.confidence.${view.confidence}`)}
            </Label>
            {view.noticeKey && (
              <Label variant="caption" muted>
                {t(view.noticeKey)}
              </Label>
            )}
            {view.unknownCodes.length > 0 && (
              <Label variant="caption" muted>
                {t("ai.unknownCodes", { codes: view.unknownCodes.join(", ") })}
              </Label>
            )}
          </Card>

          {view.causes.length > 0 && (
            <Card>
              <Label variant="heading">{t("ai.causes")}</Label>
              {view.causes.map((c, i) => (
                <View key={i} style={{ gap: 2 }}>
                  <Label>
                    {t("ai.probability", { percent: c.percent })} · {c.text}
                  </Label>
                  {c.rationale.length > 0 && (
                    <Label variant="caption" muted>
                      {c.rationale}
                    </Label>
                  )}
                  {!c.grounded && (
                    <Label variant="caption" muted>
                      {t("ai.ungrounded")}
                    </Label>
                  )}
                </View>
              ))}
            </Card>
          )}

          {view.checks.length > 0 && (
            <Card>
              <Label variant="heading">{t("ai.checks")}</Label>
              {view.checks.map((c, i) => (
                <View key={i} style={{ gap: 2 }}>
                  <Label>
                    {i + 1}. {c.step}
                  </Label>
                  <Label variant="caption" muted>
                    {c.professionalOnly ? t("ai.professionalOnly") : t(`dtc.difficulty.${c.difficulty}`)}
                    {c.tools.length > 0 ? ` · ${t("dtc.tools")}: ${c.tools.join(", ")}` : ""}
                  </Label>
                </View>
              ))}
            </Card>
          )}

          {view.sources.length > 0 && (
            <Card>
              <Label variant="heading">{t("ai.sources")}</Label>
              {view.sources.map((s) => (
                <Label key={s.id} variant="caption">
                  {s.code}: {s.title}
                  {s.draft ? ` (${t("ai.sourceDraft")})` : ""}
                </Label>
              ))}
            </Card>
          )}

          <Card>
            <Label variant="caption" muted>
              {view.disclaimer}
            </Label>
            <Label variant="caption">{t(APP_DISCLAIMER_KEY)}</Label>
          </Card>
        </>
      )}
    </Screen>
  );
}
