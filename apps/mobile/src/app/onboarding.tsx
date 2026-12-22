import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { Image, View } from "react-native";
import { Button, Icon, Label, Notice, Screen, type IconName } from "../components/ui";
import brandMark from "../../assets/brand/mark.png";
import { useSettings } from "../store/settings";
import { useTheme } from "../theme/useTheme";

const POINTS: { icon: IconName; key: string }[] = [
  { icon: "scan-outline", key: "point1" },
  { icon: "speedometer-outline", key: "point2" },
  { icon: "document-text-outline", key: "point3" },
];

export default function OnboardingScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const completeOnboarding = useSettings((s) => s.completeOnboarding);

  return (
    <Screen
      footer={
        <Button
          title={t("onboarding.start")}
          onPress={() => {
            completeOnboarding();
            router.replace("/");
          }}
        />
      }
    >
      <View style={{ alignItems: "center", gap: theme.spacing.md, paddingTop: theme.spacing.xl }}>
        <Image
          source={brandMark}
          // Decorative: the title under it names the app.
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          aria-hidden
          accessibilityIgnoresInvertColors
          style={{ width: 88, height: 88, borderRadius: 22 }}
        />
        <Label variant="title" style={{ textAlign: "center" }}>
          {t("onboarding.title")}
        </Label>
        <Label muted style={{ textAlign: "center", maxWidth: 420 }}>
          {t("onboarding.body")}
        </Label>
      </View>
      <View style={{ gap: theme.spacing.lg, marginVertical: theme.spacing.lg }}>
        {POINTS.map((p) => (
          <View key={p.key} style={{ flexDirection: "row", gap: theme.spacing.md }}>
            <View
              style={{
                width: 44,
                height: 44,
                borderRadius: theme.radius.md,
                backgroundColor: theme.colors.primarySoft,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name={p.icon} size={22} color={theme.colors.primary} />
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Label variant="label">{t(`onboarding.${p.key}Title`)}</Label>
              <Label variant="caption" muted>
                {t(`onboarding.${p.key}`)}
              </Label>
            </View>
          </View>
        ))}
      </View>
      <Notice tone="warning" title={t("onboarding.safetyTitle")}>
        {t("onboarding.safety")}
      </Notice>
      <Label variant="caption" muted style={{ textAlign: "center" }}>
        {t("onboarding.needs")}
      </Label>
    </Screen>
  );
}
