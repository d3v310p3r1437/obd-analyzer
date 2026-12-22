// Small pieces shared by the sign-in and T2 device screens.

import { router } from "expo-router";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, TextInput, View, type TextInputProps } from "react-native";
import { ageOf } from "../telematics/time";
import { useTheme } from "../theme/useTheme";
import { Button, Card, Label, Notice } from "./ui";

/** Formats "5 минутын өмнө" ("хэзээ ч" for null). */
export function useAgeText(): (at: number | null, now: number) => string {
  const { t } = useTranslation();
  return (at, now) => {
    if (at === null) return t("devices.age.never");
    const age = ageOf(at, now);
    return t(`devices.age.${age.unit}`, { n: age.value });
  };
}

/** Current time, re-rendered every `intervalMs` (for countdowns and "… ago"). */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function NotConfiguredCard() {
  const { t } = useTranslation();
  return (
    <Notice tone="info" title={t("server.notConfigured")}>
      {__DEV__
        ? `${t("server.notConfiguredText")}\n${t("server.notConfiguredDev")}`
        : t("server.notConfiguredText")}
    </Notice>
  );
}

export function SignInCard({ text }: { text: string }) {
  const { t } = useTranslation();
  return (
    <Card>
      <Label>{text}</Label>
      <Button icon="log-in-outline" title={t("auth.signIn")} onPress={() => router.push("/login")} />
    </Card>
  );
}

export function ErrorCard({ children }: { children: ReactNode }) {
  return <Notice tone="danger">{children}</Notice>;
}

export function Field(props: TextInputProps & { label: string }) {
  const theme = useTheme();
  const { label, style, ...rest } = props;
  return (
    <View style={{ gap: theme.spacing.xs }}>
      <Label variant="caption" muted>
        {label}
      </Label>
      <TextInput
        accessibilityLabel={label}
        placeholderTextColor={theme.colors.textMuted}
        autoCorrect={false}
        {...rest}
        style={[
          {
            ...theme.typography.body,
            color: theme.colors.text,
            borderColor: theme.colors.control,
            borderWidth: 1,
            borderRadius: theme.radius.md,
            paddingHorizontal: theme.spacing.md,
            paddingVertical: theme.spacing.sm,
            minHeight: 48,
            backgroundColor: theme.colors.background,
          },
          style,
        ]}
      />
    </View>
  );
}

/** One selectable row (radio-like). */
export function ChoiceRow({
  label,
  caption,
  selected,
  onPress,
  disabled = false,
}: {
  label: string;
  caption?: string;
  selected: boolean;
  onPress(): void;
  disabled?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: theme.spacing.sm,
        padding: theme.spacing.md,
        minHeight: 48,
        borderRadius: theme.radius.md,
        borderWidth: 1,
        borderColor: selected ? theme.colors.primary : theme.colors.border,
        backgroundColor: selected ? theme.colors.primarySoft : "transparent",
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <View
        style={{
          width: 18,
          height: 18,
          borderRadius: 9,
          borderWidth: 2,
          borderColor: selected ? theme.colors.primary : theme.colors.textMuted,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {selected && (
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.primary }} />
        )}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ ...theme.typography.body, color: theme.colors.text }}>{label}</Text>
        {caption !== undefined && (
          <Text style={{ ...theme.typography.caption, color: theme.colors.textMuted }}>{caption}</Text>
        )}
      </View>
    </Pressable>
  );
}
