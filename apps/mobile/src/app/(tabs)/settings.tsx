import { router } from "expo-router";
import { Switch, View } from "react-native";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../../platform/confirm";
import { BACKEND_CONFIGURED, sessionStore, useSession } from "../../auth";
import { Button, Card, Label, Screen, Segmented } from "../../components/ui";
import type { Language } from "../../i18n/languages";
import { useSettings, type ThemePreference } from "../../store/settings";
import { useTheme } from "../../theme/useTheme";

export default function SettingsScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const language = useSettings((s) => s.language);
  const themePref = useSettings((s) => s.theme);
  const engineerMode = useSettings((s) => s.engineerMode);
  const setLanguage = useSettings((s) => s.setLanguage);
  const setTheme = useSettings((s) => s.setTheme);
  const setEngineerMode = useSettings((s) => s.setEngineerMode);
  const session = useSession((s) => s.status);
  const phoneMasked = useSession((s) => s.phoneMasked);
  const expired = useSession((s) => s.expired);

  const confirmSignOut = () =>
    confirmAction({
      title: t("auth.signOutTitle"),
      message: t("auth.signOutText"),
      cancelLabel: t("auth.cancel"),
      confirmLabel: t("auth.signOut"),
      destructive: true,
      onConfirm: () => void sessionStore.getState().signOut(),
    });

  return (
    <Screen>
      <Label variant="title">{t("settings.title")}</Label>
      <Card>
        <Label variant="heading">{t("auth.account")}</Label>
        {!BACKEND_CONFIGURED ? (
          <>
            <Label>{t("server.notConfigured")}</Label>
            <Label variant="caption" muted>
              {t("server.notConfiguredText")}
            </Label>
          </>
        ) : session === "signed_in" ? (
          <>
            <Label>{t("auth.signedInAs", { phone: phoneMasked ?? "" })}</Label>
            <Button title={t("auth.signOut")} onPress={confirmSignOut} />
          </>
        ) : (
          <>
            <Label muted>{expired ? t("auth.expired") : t("auth.signedOutHint")}</Label>
            <Button
              title={t("auth.signIn")}
              disabled={session === "loading"}
              onPress={() => router.push("/login")}
            />
          </>
        )}
      </Card>
      <Card>
        <Label variant="heading">{t("settings.language")}</Label>
        <Segmented<Language>
          value={language}
          onChange={setLanguage}
          options={[
            { value: "mn", label: "Монгол" },
            { value: "en", label: "English" },
          ]}
        />
      </Card>
      <Card>
        <Label variant="heading">{t("settings.theme")}</Label>
        <Segmented<ThemePreference>
          value={themePref}
          onChange={setTheme}
          options={[
            { value: "system", label: t("settings.themeSystem") },
            { value: "light", label: t("settings.themeLight") },
            { value: "dark", label: t("settings.themeDark") },
          ]}
        />
      </Card>
      <Card>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: theme.spacing.md,
          }}
        >
          <View style={{ flex: 1 }}>
            <Label variant="heading">{t("settings.engineerMode")}</Label>
            <Label variant="caption" muted>
              {t("settings.engineerModeHint")}
            </Label>
          </View>
          <Switch value={engineerMode} onValueChange={setEngineerMode} />
        </View>
      </Card>
    </Screen>
  );
}
