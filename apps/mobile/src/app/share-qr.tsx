import { router } from "expo-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useWindowDimensions } from "react-native";
import { QrCode } from "../components/QrCode";
import { Button, Card, Label, Screen } from "../components/ui";
import { useDtcs } from "../dtc";
import { engineeringStore, useEngineering } from "../engineering";
import { pidName } from "../engineering/pid-info";
import { maskedVinFromTail } from "../engineering/share-payload";
import { useSettings } from "../store/settings";
import { useTheme } from "../theme/useTheme";

const MAX_QR_SIZE = 320;

export default function ShareQrScreen() {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const engineerMode = useSettings((s) => s.engineerMode);
  const qrText = useEngineering((s) => s.qrText);
  const payload = useEngineering((s) => s.qrPayload);
  const error = useEngineering((s) => s.error);
  const codesRead = useDtcs((s) => s.readAt !== null);

  useEffect(() => {
    if (engineerMode) engineeringStore.getState().buildQr();
  }, [engineerMode]);

  if (!engineerMode) {
    return (
      <Screen>
        <Label variant="title">{t("engineering.qrTitle")}</Label>
        <Card>
          <Label muted>{t("engineering.errors.disabled")}</Label>
        </Card>
        <Button title={t("connect.done")} onPress={() => router.back()} />
      </Screen>
    );
  }

  const size = Math.min(MAX_QR_SIZE, width - theme.spacing.lg * 4);
  const vin = maskedVinFromTail(payload?.vin6);

  return (
    <Screen>
      <Label variant="title">{t("engineering.qrTitle")}</Label>
      <Label variant="caption" muted>
        {t("engineering.qrHint")}
      </Label>
      {!codesRead && (
        <Card>
          <Label variant="caption">{t("engineering.qrReadCodesFirst")}</Label>
        </Card>
      )}
      {qrText && (
        <Card>
          <QrCode text={qrText} size={size} label={t("engineering.qrLabel")} />
        </Card>
      )}
      {error && <Label muted>{t(`engineering.errors.${error}`)}</Label>}

      {payload && (
        <Card>
          <Label variant="heading">{t("engineering.qrContents")}</Label>
          <Label variant="caption">
            {t("engineering.qrTime")}: {new Date(payload.ts * 1000).toLocaleString(i18n.language)}
          </Label>
          <Label variant="caption">
            {t("engineering.qrVin")}: {vin ?? t("engineering.qrNoVin")}
          </Label>
          {payload.proto && (
            <Label variant="caption">
              {t("engineering.qrProtocol")}: {payload.proto}
            </Label>
          )}
          <Label variant="caption">
            {t("engineering.qrCodes", { count: payload.dtc.length })}:{" "}
            {payload.dtc.length === 0
              ? t("engineering.qrNoCodes")
              : payload.dtc.map(([code, kind]) => `${code} (${t(`engineering.kind.${kind}`)})`).join(", ")}
          </Label>
          {payload.val.map(([pid, field, value, unit]) => (
            <Label key={`${pid}:${field}`} variant="caption">
              {pidName(pid, i18n.language)}: {value} {unit}
            </Label>
          ))}
          {payload.cut && (
            <Label variant="caption" muted>
              {t("engineering.qrCut")}
            </Label>
          )}
        </Card>
      )}

      <Card>
        <Label variant="caption" muted>
          {t("engineering.qrPrivacy")}
        </Label>
      </Card>
      <Button title={t("engineering.qrRefresh")} onPress={() => engineeringStore.getState().buildQr()} />
      <Button title={t("connect.done")} onPress={() => router.back()} />
    </Screen>
  );
}
