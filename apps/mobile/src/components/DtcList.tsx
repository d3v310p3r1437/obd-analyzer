import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { localized, type DtcItem } from "../dtc/dtc-store";
import { dtcStore, useDtcs } from "../dtc";
import { severityColor } from "../theme/tokens";
import { useTheme } from "../theme/useTheme";
import { Badge, Button, Card, Icon, Label, Notice, type Tone } from "./ui";

const SEVERITY_TONE: Tone[] = ["info", "success", "warning", "danger"];
/** Verdict banner tone by the worst code: minor codes stay calm (info), not "success". */
const VERDICT_TONE: Tone[] = ["info", "info", "warning", "danger"];

function DtcRow({ item, divider }: { item: DtcItem; divider: boolean }) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const accent = item.severity === null ? theme.colors.border : severityColor(item.severity, theme.scheme);
  const title = item.title ? localized(item.title, i18n.language) : t("dtc.unknown");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.code}. ${title}${item.severity !== null ? `. ${t(`severity.${item.severity}`)}` : ""}`}
      onPress={() => router.push({ pathname: "/dtc/[code]", params: { code: item.code } })}
      style={({ pressed }) => ({
        flexDirection: "row",
        gap: theme.spacing.md,
        alignItems: "center",
        paddingVertical: theme.spacing.md,
        borderTopWidth: divider ? 1 : 0,
        borderTopColor: theme.colors.border,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <View style={{ width: 4, alignSelf: "stretch", borderRadius: 2, backgroundColor: accent }} />
      <View style={{ flex: 1, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.sm, flexWrap: "wrap" }}>
          <Label variant="heading">{item.code}</Label>
          {item.severity !== null && (
            <Badge tone={SEVERITY_TONE[item.severity] ?? "info"} text={t(`severity.${item.severity}`)} />
          )}
        </View>
        <Label>{title}</Label>
        {item.severity !== null && item.driveOk && (
          <Label variant="caption" muted>
            {t(`dtc.driveOk.${item.driveOk}`)}
          </Label>
        )}
      </View>
      <Icon name="chevron-forward" size={18} color={theme.colors.textMuted} />
    </Pressable>
  );
}

export function DtcList() {
  const { t } = useTranslation();
  const theme = useTheme();
  const status = useDtcs((s) => s.status);
  const error = useDtcs((s) => s.error);
  const sections = useDtcs((s) => s.sections);
  const total = sections.reduce((n, s) => n + s.count, 0);
  const severities = sections.flatMap((s) => s.ecus.flatMap((g) => g.items.map((i) => i.severity)));
  const known = severities.filter((v): v is number => v !== null);
  const worst = known.length > 0 ? Math.max(...known) : null;
  const read = status === "done";

  return (
    <View style={{ gap: theme.spacing.md }}>
      {error && <Notice tone="danger">{t(`dtc.errors.${error}`)}</Notice>}
      {read && sections.length === 0 && (
        <Notice tone="success" title={t("dtc.noneTitle")}>
          {t("dtc.none")}
        </Notice>
      )}
      {read && total > 0 && (
        <Notice
          tone={worst === null ? "info" : (VERDICT_TONE[worst] ?? "info")}
          title={t("dtc.summary", { count: total })}
        >
          {worst === null ? undefined : t(`dtc.verdict.${worst}`)}
        </Notice>
      )}
      {sections.map((section) => (
        <Card key={section.kind}>
          <Label variant="label">
            {t(`dtc.kinds.${section.kind}`)} ({section.count})
          </Label>
          <Label variant="caption" muted>
            {t(`dtc.kindHints.${section.kind}`)}
          </Label>
          {section.ecus.map((group) => (
            <View key={group.ecu} style={{ marginTop: theme.spacing.xs }}>
              <Label variant="caption" muted>
                {group.ecu} · {t(`ecuRole.${group.role ?? "other"}`)}
              </Label>
              {group.items.map((item, i) => (
                <DtcRow key={item.code} item={item} divider={i > 0} />
              ))}
            </View>
          ))}
        </Card>
      ))}
      {!read && !error && status !== "reading" && <Label muted>{t("dtc.notRead")}</Label>}
      <Button
        title={status === "reading" ? t("dtc.reading") : read ? t("dtc.reread") : t("dtc.read")}
        variant={read ? "secondary" : "primary"}
        icon={read ? "refresh" : "scan-outline"}
        loading={status === "reading"}
        onPress={() => void dtcStore.getState().read()}
      />
      {sections.some((s) => s.kind !== "permanent") && (
        <Button
          variant="danger"
          icon="trash-outline"
          title={t("clear.open")}
          onPress={() => router.push("/clear-dtcs")}
        />
      )}
    </View>
  );
}
