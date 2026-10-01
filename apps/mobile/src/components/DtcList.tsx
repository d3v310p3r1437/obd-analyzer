import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { localized, type DtcItem } from "../dtc/dtc-store";
import { dtcStore, useDtcs } from "../dtc";
import { severityColor } from "../theme/tokens";
import { useTheme } from "../theme/useTheme";
import { Button, Card, Label } from "./ui";

function DtcRow({ item }: { item: DtcItem }) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const accent = item.severity === null ? theme.colors.border : severityColor(item.severity, theme.scheme);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push({ pathname: "/dtc/[code]", params: { code: item.code } })}
      style={{ borderLeftWidth: 4, borderLeftColor: accent, paddingLeft: theme.spacing.md, gap: 2 }}
    >
      <Label variant="heading">{item.code}</Label>
      <Label>{item.title ? localized(item.title, i18n.language) : t("dtc.unknown")}</Label>
      {item.severity !== null && item.driveOk && (
        <Label variant="caption" muted>
          {t(`severity.${item.severity}`)} · {t(`dtc.driveOk.${item.driveOk}`)}
        </Label>
      )}
    </Pressable>
  );
}

export function DtcList() {
  const { t } = useTranslation();
  const theme = useTheme();
  const status = useDtcs((s) => s.status);
  const error = useDtcs((s) => s.error);
  const sections = useDtcs((s) => s.sections);

  return (
    <View style={{ gap: theme.spacing.md }}>
      <Button
        title={status === "reading" ? t("dtc.reading") : t("dtc.read")}
        disabled={status === "reading"}
        onPress={() => void dtcStore.getState().read()}
      />
      {error && <Label muted>{t(`dtc.errors.${error}`)}</Label>}
      {status === "done" && sections.length === 0 && (
        <Card>
          <Label>{t("dtc.none")}</Label>
        </Card>
      )}
      {sections.some((s) => s.kind !== "permanent") && (
        <Button title={t("clear.open")} onPress={() => router.push("/clear-dtcs")} />
      )}
      {sections.map((section) => (
        <Card key={section.kind}>
          <Label variant="heading">
            {t(`dtc.kinds.${section.kind}`)} ({section.count})
          </Label>
          <Label variant="caption" muted>
            {t(`dtc.kindHints.${section.kind}`)}
          </Label>
          {section.ecus.map((group) => (
            <View key={group.ecu} style={{ gap: theme.spacing.sm, marginTop: theme.spacing.sm }}>
              <Label variant="caption" muted>
                {group.ecu} — {t(`ecuRole.${group.role ?? "other"}`)}
              </Label>
              {group.items.map((item) => (
                <DtcRow key={item.code} item={item} />
              ))}
            </View>
          ))}
        </Card>
      ))}
    </View>
  );
}
