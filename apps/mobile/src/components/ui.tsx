import type { ReactNode } from "react";
import { Pressable, ScrollView, Text, View, type TextStyle } from "react-native";
import { useTheme } from "../theme/useTheme";

export function Screen({ children }: { children: ReactNode }) {
  const t = useTheme();
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: t.colors.background }}
      contentContainerStyle={{ padding: t.spacing.lg, gap: t.spacing.md }}
    >
      {children}
    </ScrollView>
  );
}

type Variant = "title" | "heading" | "body" | "caption";

export function Label({
  children,
  variant = "body",
  muted = false,
}: {
  children: ReactNode;
  variant?: Variant;
  muted?: boolean;
}) {
  const t = useTheme();
  const style: TextStyle = { ...t.typography[variant], color: muted ? t.colors.textMuted : t.colors.text };
  return <Text style={style}>{children}</Text>;
}

export function Card({ children }: { children: ReactNode }) {
  const t = useTheme();
  return (
    <View
      style={{
        backgroundColor: t.colors.surface,
        borderColor: t.colors.border,
        borderWidth: 1,
        borderRadius: t.radius.md,
        padding: t.spacing.lg,
        gap: t.spacing.sm,
      }}
    >
      {children}
    </View>
  );
}

export function Button({
  title,
  onPress,
  disabled = false,
}: {
  title: string;
  onPress(): void;
  disabled?: boolean;
}) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        backgroundColor: t.colors.primary,
        opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
        borderRadius: t.radius.md,
        paddingVertical: t.spacing.md,
        paddingHorizontal: t.spacing.lg,
        alignItems: "center",
      })}
    >
      <Text style={{ ...t.typography.body, color: t.colors.onPrimary, fontWeight: "600" }}>{title}</Text>
    </Pressable>
  );
}

/** Segmented choice, e.g. language or theme. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange(value: T): void;
}) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", gap: t.spacing.sm }}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(o.value)}
            style={{
              flex: 1,
              paddingVertical: t.spacing.sm,
              borderRadius: t.radius.sm,
              borderWidth: 1,
              borderColor: active ? t.colors.primary : t.colors.border,
              backgroundColor: active ? t.colors.primary : t.colors.surface,
              alignItems: "center",
            }}
          >
            <Text style={{ ...t.typography.caption, color: active ? t.colors.onPrimary : t.colors.text }}>
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
