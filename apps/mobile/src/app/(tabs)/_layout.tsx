import Ionicons from "@expo/vector-icons/Ionicons";
import { Redirect, Tabs } from "expo-router";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "../../platform/safe-area";
import { useSettings } from "../../store/settings";
import { useTheme } from "../../theme/useTheme";

type IconName = ComponentProps<typeof Ionicons>["name"];

const TABS: { name: string; title: string; icon: IconName; iconActive: IconName }[] = [
  { name: "index", title: "tabs.garage", icon: "car-sport-outline", iconActive: "car-sport" },
  { name: "diagnostics", title: "tabs.diagnostics", icon: "pulse-outline", iconActive: "pulse" },
  { name: "live", title: "tabs.live", icon: "speedometer-outline", iconActive: "speedometer" },
  { name: "settings", title: "tabs.settings", icon: "settings-outline", iconActive: "settings" },
];

export default function TabsLayout() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const onboarded = useSettings((s) => s.onboarded);
  if (!onboarded) return <Redirect href="/onboarding" />;

  // Tablets and desktop browsers: a side rail instead of a stretched bottom bar.
  const wide = width >= theme.layout.wideBreakpoint;

  return (
    <Tabs
      screenOptions={{
        // Each screen shows its own large title; a second header bar only repeated it.
        headerShown: false,
        tabBarPosition: wide ? "left" : "bottom",
        tabBarVariant: wide ? "material" : "uikit",
        tabBarLabelPosition: wide ? "beside-icon" : "below-icon",
        tabBarStyle: {
          backgroundColor: theme.colors.surface,
          borderTopColor: theme.colors.border,
          borderRightColor: theme.colors.border,
          ...(wide
            ? { width: 232, paddingTop: theme.spacing.xl }
            : { height: 68 + insets.bottom, paddingTop: 4, paddingBottom: 6 + insets.bottom }),
        },
        tabBarLabelStyle: { fontSize: wide ? 15 : 12, lineHeight: wide ? 20 : 16, fontWeight: "600" },
        tabBarActiveTintColor: theme.colors.primary,
        tabBarInactiveTintColor: theme.colors.textMuted,
        ...(wide ? { tabBarActiveBackgroundColor: theme.colors.primarySoft } : {}),
        sceneStyle: { backgroundColor: theme.colors.background },
      }}
    >
      {TABS.map((tab) => (
        <Tabs.Screen
          key={tab.name}
          name={tab.name}
          options={{
            title: t(tab.title),
            // The same colors as the tint above: the navigator's color may be a value Ionicons does not take.
            tabBarIcon: ({ focused, size }) => (
              <Ionicons
                name={focused ? tab.iconActive : tab.icon}
                size={size}
                color={focused ? theme.colors.primary : theme.colors.textMuted}
              />
            ),
          }}
        />
      ))}
    </Tabs>
  );
}
