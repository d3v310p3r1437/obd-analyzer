import { Redirect, Tabs } from "expo-router";
import { useTranslation } from "react-i18next";
import { useSettings } from "../../store/settings";
import { useTheme } from "../../theme/useTheme";

export default function TabsLayout() {
  const { t } = useTranslation();
  const theme = useTheme();
  const onboarded = useSettings((s) => s.onboarded);
  if (!onboarded) return <Redirect href="/onboarding" />;

  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: theme.colors.surface },
        headerTintColor: theme.colors.text,
        tabBarStyle: { backgroundColor: theme.colors.surface, borderTopColor: theme.colors.border },
        tabBarActiveTintColor: theme.colors.primary,
        tabBarInactiveTintColor: theme.colors.textMuted,
      }}
    >
      <Tabs.Screen name="index" options={{ title: t("tabs.garage") }} />
      <Tabs.Screen name="diagnostics" options={{ title: t("tabs.diagnostics") }} />
      <Tabs.Screen name="live" options={{ title: t("tabs.live") }} />
      <Tabs.Screen name="settings" options={{ title: t("tabs.settings") }} />
    </Tabs>
  );
}
