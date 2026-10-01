import { useTranslation } from "react-i18next";
import { Button, Card, Label, Screen } from "../../components/ui";

// Adapter connection arrives with P1-12 (BLE transport) and P1-13 (connection flow).
export default function DiagnosticsScreen() {
  const { t } = useTranslation();
  return (
    <Screen>
      <Label variant="title">{t("diagnostics.title")}</Label>
      <Card>
        <Label muted>{t("diagnostics.notConnected")}</Label>
        <Button title={t("diagnostics.connect")} onPress={() => undefined} disabled />
      </Card>
    </Screen>
  );
}
