import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { sessionStore } from "../auth";
import { i18n, initI18n } from "../i18n";
import { settingsStore, useSettings } from "../store/settings";
import { useTheme } from "../theme/useTheme";

// Initialise once with the device language and mirror it into settings.
settingsStore.getState().setLanguage(initI18n().language === "en" ? "en" : "mn");
// Restore a saved sign-in (secure store); also installs the session as the AI screen's token provider.
void sessionStore.getState().init();

export default function RootLayout() {
  const language = useSettings((s) => s.language);
  const t = useTheme();

  useEffect(() => {
    void i18n.changeLanguage(language);
  }, [language]);

  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider>
        <StatusBar style={t.scheme === "dark" ? "light" : "dark"} />
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: t.colors.background } }}>
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="onboarding" options={{ presentation: "modal" }} />
          <Stack.Screen name="connect" options={{ presentation: "modal" }} />
          <Stack.Screen name="clear-dtcs" options={{ presentation: "modal" }} />
          <Stack.Screen name="prepurchase" />
          <Stack.Screen name="hybrid-battery" />
          <Stack.Screen name="recordings" options={{ presentation: "modal" }} />
          <Stack.Screen name="share-qr" options={{ presentation: "modal" }} />
          <Stack.Screen name="login" options={{ presentation: "modal" }} />
        </Stack>
      </SafeAreaProvider>
    </I18nextProvider>
  );
}
