import { useTranslation } from "react-i18next";
import { Card, Label, Screen } from "../../components/ui";

// Live data dashboard arrives with P1-16.
export default function LiveScreen() {
  const { t } = useTranslation();
  return (
    <Screen>
      <Label variant="title">{t("live.title")}</Label>
      <Card>
        <Label muted>{t("live.notConnected")}</Label>
      </Card>
    </Screen>
  );
}
