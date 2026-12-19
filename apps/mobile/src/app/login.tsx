import { Stack, router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { BACKEND_CONFIGURED, sessionStore, useSession } from "../auth";
import { ErrorCard, Field, NotConfiguredCard, useNow } from "../components/telematics-ui";
import { Button, Card, Label, Screen } from "../components/ui";
import { useTheme } from "../theme/useTheme";

/**
 * Phone OTP sign-in (P2-07 backend): number → SMS code → signed in. The phone number stays in memory
 * only until the code is accepted; the screen shows it masked.
 */
export default function LoginScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const status = useSession((s) => s.status);
  const expired = useSession((s) => s.expired);
  const login = useSession((s) => s.login);
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const now = useNow();

  useEffect(() => {
    void sessionStore.getState().init();
  }, []);

  // Signed in: close the modal.
  useEffect(() => {
    if (status === "signed_in") router.back();
  }, [status]);

  const header = <Stack.Screen options={{ headerShown: true, title: t("auth.title") }} />;
  if (!BACKEND_CONFIGURED) {
    return (
      <Screen>
        {header}
        <NotConfiguredCard />
        <Button title={t("connect.done")} onPress={() => router.back()} />
      </Screen>
    );
  }

  const resendIn =
    login.resendAvailableAt !== null ? Math.max(0, Math.ceil((login.resendAvailableAt - now) / 1000)) : 0;
  const errorText =
    login.error === null
      ? null
      : login.error === "rate_limited" && login.retryAfterSeconds !== null
        ? t("auth.error.rate_limited_wait", { n: login.retryAfterSeconds })
        : t(`auth.error.${login.error}`);

  return (
    <Screen>
      {header}
      <Label variant="title">{t("auth.title")}</Label>
      {expired && <Label muted>{t("auth.expired")}</Label>}

      {login.step === "phone" ? (
        <Card>
          <Label>{t("auth.intro")}</Label>
          <Field
            label={t("auth.phone")}
            placeholder={t("auth.phoneHint")}
            value={phone}
            onChangeText={setPhone}
            keyboardType="phone-pad"
            autoComplete="tel"
            textContentType="telephoneNumber"
            maxLength={20}
            editable={!login.busy}
          />
          {login.busy ? (
            <ActivityIndicator color={theme.colors.primary} />
          ) : (
            <Button
              title={t("auth.sendCode")}
              disabled={phone.trim().length === 0}
              onPress={() => void sessionStore.getState().requestCode(phone)}
            />
          )}
          <Label variant="caption" muted>
            {t("auth.privacy")}
          </Label>
        </Card>
      ) : (
        <Card>
          <Label>{t("auth.codeSentTo", { phone: login.phoneMasked ?? "" })}</Label>
          <Field
            label={t("auth.code")}
            placeholder={t("auth.codeHint")}
            value={code}
            onChangeText={setCode}
            keyboardType="number-pad"
            autoComplete="sms-otp"
            textContentType="oneTimeCode"
            maxLength={7}
            editable={!login.busy}
          />
          {login.busy ? (
            <ActivityIndicator color={theme.colors.primary} />
          ) : (
            <Button
              title={t("auth.verify")}
              disabled={code.trim().length === 0}
              onPress={() => void sessionStore.getState().verifyCode(code)}
            />
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.md }}>
            <TextLink
              title={resendIn > 0 ? t("auth.resendIn", { n: resendIn }) : t("auth.resend")}
              disabled={login.busy || resendIn > 0}
              onPress={() => {
                setCode("");
                void sessionStore.getState().resendCode();
              }}
            />
            <TextLink
              title={t("auth.changePhone")}
              disabled={login.busy}
              onPress={() => {
                setCode("");
                sessionStore.getState().editPhone();
              }}
            />
          </View>
        </Card>
      )}

      {errorText !== null && <ErrorCard>{errorText}</ErrorCard>}
    </Screen>
  );
}

function TextLink({ title, onPress, disabled }: { title: string; onPress(): void; disabled: boolean }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
    >
      <Text
        style={{
          ...theme.typography.caption,
          color: disabled ? theme.colors.textMuted : theme.colors.primary,
          fontWeight: "600",
          paddingVertical: theme.spacing.xs,
        }}
      >
        {title}
      </Text>
    </Pressable>
  );
}
