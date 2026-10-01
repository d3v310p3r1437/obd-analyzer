import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { Button, Card, Label, Screen } from "../components/ui";
import { useSettings } from "../store/settings";

export default function OnboardingScreen() {
  const { t } = useTranslation();
  const completeOnboarding = useSettings((s) => s.completeOnboarding);

  return (
    <Screen>
      <Label variant="title">{t("onboarding.title")}</Label>
      <Label>{t("onboarding.body")}</Label>
      <Card>
        <Label variant="caption">{t("onboarding.safety")}</Label>
      </Card>
      <Button
        title={t("onboarding.start")}
        onPress={() => {
          completeOnboarding();
          router.replace("/");
        }}
      />
    </Screen>
  );
}
