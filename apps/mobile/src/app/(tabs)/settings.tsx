import { router } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { confirmAction } from "../../platform/confirm";
import { BACKEND_CONFIGURED, useSession } from "../../auth";
import { signOut } from "../../sign-out";
import {
  Button,
  Card,
  Icon,
  Label,
  Notice,
  Screen,
  SectionTitle,
  Segmented,
  Toggle,
} from "../../components/ui";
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
  // Phone: the saved garage, reports and notes stay unless the user ticks this (off by default).
  const [removeLocal, setRemoveLocal] = useState(false);

  const confirmSignOut = () => {
    // Web: sign-out always removes the browser's saved data; the phone only when the box is ticked. Either way
    // changes not in the account yet go with it.
    const removes = signOut.clearsLocalData || removeLocal;
    const unsynced = signOut.unsyncedCount({ removeLocalData: removeLocal });
    const message = removes
      ? [
          signOut.clearsLocalData ? t("auth.signOutTextWeb") : t("auth.signOutTextRemove"),
          unsynced > 0 ? t("auth.signOutUnsynced", { count: unsynced }) : null,
        ]
          .filter((line): line is string => line !== null)
          .join("\n\n")
      : t("auth.signOutText");
    confirmAction({
      title: t("auth.signOutTitle"),
      message,
      cancelLabel: t("auth.cancel"),
      confirmLabel: t("auth.signOut"),
      destructive: true,
      onConfirm: () => void signOut.signOut({ removeLocalData: removeLocal }),
    });
  };

  return (
    <Screen title={t("settings.title")}>
      <SectionTitle>{t("auth.account")}</SectionTitle>
      <Card>
        {!BACKEND_CONFIGURED ? (
          <Notice tone="info" title={t("server.notConfigured")}>
            {__DEV__
              ? `${t("server.notConfiguredText")}\n${t("server.notConfiguredDev")}`
              : t("server.notConfiguredText")}
          </Notice>
        ) : session === "signed_in" ? (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.md }}>
              <Icon name="person-circle-outline" size={32} color={theme.colors.primary} />
              <Label style={{ flex: 1 }}>{t("auth.signedInAs", { phone: phoneMasked ?? "" })}</Label>
            </View>
            {!signOut.clearsLocalData && (
              <Toggle
                label={t("auth.signOutRemoveLocal")}
                hint={t("auth.signOutRemoveLocalHint")}
                value={removeLocal}
                onValueChange={setRemoveLocal}
              />
            )}
            <Button
              variant="outline"
              icon="log-out-outline"
              title={t("auth.signOut")}
              onPress={confirmSignOut}
            />
          </>
        ) : (
          <>
            <Label muted>{expired ? t("auth.expired") : t("auth.signedOutHint")}</Label>
            <Button
              title={t("auth.signIn")}
              icon="log-in-outline"
              disabled={session === "loading"}
              onPress={() => router.push("/login")}
            />
          </>
        )}
      </Card>

      <SectionTitle>{t("settings.appearance")}</SectionTitle>
      <Card>
        <Label variant="label">{t("settings.language")}</Label>
        <Segmented<Language>
          accessibilityLabel={t("settings.language")}
          value={language}
          onChange={setLanguage}
          options={[
            { value: "mn", label: "Монгол" },
            { value: "en", label: "English" },
          ]}
        />
        <Label variant="label" style={{ marginTop: theme.spacing.sm }}>
          {t("settings.theme")}
        </Label>
        <Segmented<ThemePreference>
          accessibilityLabel={t("settings.theme")}
          value={themePref}
          onChange={setTheme}
          options={[
            { value: "system", label: t("settings.themeSystem") },
            { value: "light", label: t("settings.themeLight") },
            { value: "dark", label: t("settings.themeDark") },
          ]}
        />
      </Card>

      <SectionTitle>{t("settings.advanced")}</SectionTitle>
      <Card>
        <Toggle
          label={t("settings.engineerMode")}
          hint={t("settings.engineerModeHint")}
          value={engineerMode}
          onValueChange={setEngineerMode}
        />
      </Card>
    </Screen>
  );
}
