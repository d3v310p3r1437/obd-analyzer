// Shared UI building blocks. Screens use these instead of styling raw views, so spacing, colour, focus
// and touch-target rules live in one place (design tokens: ../theme/tokens.ts).
import Ionicons from "@expo/vector-icons/Ionicons";
import { router } from "expo-router";
import type { ComponentProps, ReactNode } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  Text,
  View,
  type PressableStateCallbackType,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { useTheme } from "../theme/useTheme";

export type IconName = ComponentProps<typeof Ionicons>["name"];
type Theme = ReturnType<typeof useTheme>;

/** react-native-web adds hover/focus to the press state; native only has `pressed`. */
type InteractionState = PressableStateCallbackType & { hovered?: boolean; focused?: boolean };

/** Visible keyboard focus on the web (no effect on phones). */
function focusRing(theme: Theme, state: InteractionState): ViewStyle {
  if (Platform.OS !== "web" || !state.focused) return {};
  return {
    outlineColor: theme.colors.focus,
    outlineWidth: 2,
    outlineStyle: "solid",
    outlineOffset: 2,
  } as ViewStyle;
}

export function Icon({ name, size = 20, color }: { name: IconName; size?: number; color?: string }) {
  const theme = useTheme();
  return <Ionicons name={name} size={size} color={color ?? theme.colors.text} accessibilityElementsHidden />;
}

function BackButton({ variant }: { variant: "back" | "close" }) {
  const theme = useTheme();
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={variant === "close" ? t("common.close") : t("common.back")}
      hitSlop={8}
      onPress={() => (router.canGoBack() ? router.back() : router.replace("/"))}
      style={(s) => {
        const st = s as InteractionState;
        return {
          width: theme.layout.minTouch,
          height: theme.layout.minTouch,
          marginLeft: -theme.spacing.sm,
          borderRadius: theme.radius.pill,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: st.hovered || st.pressed ? theme.colors.surface : "transparent",
          ...focusRing(theme, st),
        };
      }}
    >
      <Icon name={variant === "close" ? "close" : "chevron-back"} size={26} />
    </Pressable>
  );
}

/**
 * A screen: scrolling content in a readable column (centred on wide screens), with an optional title
 * block. `back` shows a back (stack screens) or close (modals) button, which the web otherwise lacks.
 */
export function Screen({
  children,
  title,
  subtitle,
  back,
  footer,
}: {
  children: ReactNode;
  title?: string;
  subtitle?: string;
  back?: "back" | "close";
  /** Pinned under the content (the main action of a flow). */
  footer?: ReactNode;
}) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const column: ViewStyle = { width: "100%", maxWidth: t.layout.maxContentWidth, alignSelf: "center" };
  return (
    <View style={{ flex: 1, backgroundColor: t.colors.background }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingTop: insets.top + t.spacing.md,
          paddingBottom: t.spacing.xxl,
          paddingHorizontal: t.spacing.lg,
        }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={[column, { gap: t.spacing.md }]}>
          {(title !== undefined || back) && (
            <View style={{ gap: t.spacing.xs, marginBottom: t.spacing.xs }}>
              {back && <BackButton variant={back} />}
              {title !== undefined && (
                <Text accessibilityRole="header" style={{ ...t.typography.title, color: t.colors.text }}>
                  {title}
                </Text>
              )}
              {subtitle !== undefined && (
                <Text style={{ ...t.typography.body, color: t.colors.textMuted }}>{subtitle}</Text>
              )}
            </View>
          )}
          {children}
        </View>
      </ScrollView>
      {footer && (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: t.colors.border,
            backgroundColor: t.colors.background,
            paddingHorizontal: t.spacing.lg,
            paddingTop: t.spacing.md,
            paddingBottom: insets.bottom + t.spacing.md,
          }}
        >
          <View style={[column, { gap: t.spacing.sm }]}>{footer}</View>
        </View>
      )}
    </View>
  );
}

type Variant = "title" | "heading" | "body" | "label" | "caption";

export function Label({
  children,
  variant = "body",
  muted = false,
  color,
  style,
}: {
  children: ReactNode;
  variant?: Variant;
  muted?: boolean;
  color?: string;
  style?: StyleProp<TextStyle>;
}) {
  const t = useTheme();
  const base: TextStyle = {
    ...t.typography[variant],
    color: color ?? (muted ? t.colors.textMuted : t.colors.text),
  };
  return (
    <Text accessibilityRole={variant === "title" ? "header" : undefined} style={[base, style]}>
      {children}
    </Text>
  );
}

/** Group label above a card or list. */
export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  const t = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        marginTop: t.spacing.sm,
      }}
    >
      <Text accessibilityRole="header" style={{ ...t.typography.label, color: t.colors.textMuted }}>
        {children}
      </Text>
      {action}
    </View>
  );
}

export function Card({
  children,
  tone = "default",
  padded = true,
}: {
  children: ReactNode;
  tone?: "default" | "accent";
  /** False for lists of rows that bring their own padding. */
  padded?: boolean;
}) {
  const t = useTheme();
  return (
    <View
      style={{
        backgroundColor: tone === "accent" ? t.colors.primarySoft : t.colors.surface,
        borderColor: tone === "accent" ? t.colors.primarySoft : t.colors.border,
        borderWidth: 1,
        borderRadius: t.radius.lg,
        padding: padded ? t.spacing.lg : 0,
        gap: t.spacing.sm,
        overflow: "hidden",
      }}
    >
      {children}
    </View>
  );
}

export type ButtonVariant = "primary" | "secondary" | "outline" | "danger" | "ghost";

/**
 * One primary button per screen (the main next step); others are secondary/outline. `danger` is for
 * actions that delete or change something (clear codes, unbind, sign out, disconnect).
 */
export function Button({
  title,
  onPress,
  disabled = false,
  variant = "primary",
  icon,
  loading = false,
  accessibilityHint,
}: {
  title: string;
  onPress(): void;
  disabled?: boolean;
  variant?: ButtonVariant;
  icon?: IconName;
  loading?: boolean;
  accessibilityHint?: string;
}) {
  const t = useTheme();
  const palette: Record<ButtonVariant, { bg: string; fg: string; border: string }> = {
    primary: { bg: t.colors.primary, fg: t.colors.onPrimary, border: t.colors.primary },
    secondary: { bg: t.colors.primarySoft, fg: t.colors.primary, border: t.colors.primarySoft },
    outline: { bg: "transparent", fg: t.colors.text, border: t.colors.border },
    danger: { bg: t.colors.dangerSoft, fg: t.colors.danger, border: t.colors.dangerSoft },
    ghost: { bg: "transparent", fg: t.colors.primary, border: "transparent" },
  };
  const p = palette[variant];
  const inactive = disabled || loading;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive, busy: loading }}
      accessibilityHint={accessibilityHint}
      disabled={inactive}
      onPress={onPress}
      style={(s) => {
        const st = s as InteractionState;
        return {
          backgroundColor: p.bg,
          borderColor: p.border,
          borderWidth: 1,
          opacity: disabled ? 0.45 : st.pressed ? 0.85 : st.hovered ? 0.92 : 1,
          borderRadius: t.radius.md,
          minHeight: 48,
          paddingVertical: t.spacing.sm,
          paddingHorizontal: t.spacing.lg,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: t.spacing.sm,
          ...focusRing(t, st),
        };
      }}
    >
      {loading ? (
        <ActivityIndicator size="small" color={p.fg} />
      ) : (
        icon && <Ionicons name={icon} size={20} color={p.fg} accessibilityElementsHidden />
      )}
      <Text style={{ ...t.typography.label, color: p.fg, textAlign: "center", flexShrink: 1 }}>{title}</Text>
    </Pressable>
  );
}

export type Tone = "info" | "warning" | "danger" | "success";

const TONE_ICON: Record<Tone, IconName> = {
  info: "information-circle",
  warning: "warning",
  danger: "alert-circle",
  success: "checkmark-circle",
};

function toneColors(t: Theme): Record<Tone | "neutral", { fg: string; bg: string }> {
  return {
    info: { fg: t.colors.primary, bg: t.colors.infoSoft },
    warning: { fg: t.colors.warning, bg: t.colors.warningSoft },
    danger: { fg: t.colors.danger, bg: t.colors.dangerSoft },
    success: { fg: t.colors.success, bg: t.colors.successSoft },
    neutral: { fg: t.colors.textMuted, bg: t.colors.background },
  };
}

/** A message that needs attention: safety warnings, errors, results. Announced to screen readers. */
export function Notice({
  tone = "info",
  title,
  children,
  action,
}: {
  tone?: Tone;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const t = useTheme();
  const c = toneColors(t)[tone];
  return (
    <View
      accessibilityRole={tone === "danger" || tone === "warning" ? "alert" : undefined}
      style={{
        flexDirection: "row",
        gap: t.spacing.md,
        backgroundColor: c.bg,
        borderRadius: t.radius.md,
        padding: t.spacing.md,
      }}
    >
      <Ionicons name={TONE_ICON[tone]} size={22} color={c.fg} accessibilityElementsHidden />
      <View style={{ flex: 1, gap: t.spacing.xs }}>
        {title !== undefined && <Label variant="label">{title}</Label>}
        {typeof children === "string" || Array.isArray(children) ? (
          <Label variant="caption">{children}</Label>
        ) : (
          children
        )}
        {action}
      </View>
    </View>
  );
}

/** A row: icon, title, optional subtitle, trailing value and chevron when tappable. Stack them in a Card. */
export function ListRow({
  title,
  subtitle,
  icon,
  iconColor,
  value,
  onPress,
  divider = false,
  accessibilityLabel,
}: {
  title: string;
  subtitle?: string;
  icon?: IconName;
  iconColor?: string;
  value?: ReactNode;
  onPress?(): void;
  divider?: boolean;
  accessibilityLabel?: string;
}) {
  const t = useTheme();
  const content = (
    <>
      {icon && (
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: t.radius.sm,
            backgroundColor: t.colors.primarySoft,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Ionicons name={icon} size={20} color={iconColor ?? t.colors.primary} accessibilityElementsHidden />
        </View>
      )}
      <View style={{ flex: 1, gap: 2 }}>
        <Label variant="label">{title}</Label>
        {subtitle !== undefined && (
          <Label variant="caption" muted>
            {subtitle}
          </Label>
        )}
      </View>
      {typeof value === "string" ? (
        <Label variant="caption" muted>
          {value}
        </Label>
      ) : (
        value
      )}
      {onPress && (
        <Ionicons name="chevron-forward" size={18} color={t.colors.textMuted} accessibilityElementsHidden />
      )}
    </>
  );
  const rowStyle: ViewStyle = {
    flexDirection: "row",
    alignItems: "center",
    gap: t.spacing.md,
    minHeight: 56,
    paddingVertical: t.spacing.sm,
    paddingHorizontal: t.spacing.lg,
    borderTopWidth: divider ? 1 : 0,
    borderTopColor: t.colors.border,
  };
  if (!onPress) return <View style={rowStyle}>{content}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={(s) => {
        const st = s as InteractionState;
        return {
          ...rowStyle,
          backgroundColor: st.pressed || st.hovered ? t.colors.primarySoft : "transparent",
          ...focusRing(t, st),
        };
      }}
    >
      {content}
    </Pressable>
  );
}

/** Switch in the app's colours; the whole row (label + switch) toggles it. */
export function Toggle({
  label,
  hint,
  value,
  onValueChange,
  disabled = false,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onValueChange(value: boolean): void;
  disabled?: boolean;
}) {
  const t = useTheme();
  const webColors =
    Platform.OS === "web" ? ({ activeThumbColor: t.colors.onPrimary } as Record<string, string>) : {};
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      style={(s) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: t.spacing.md,
        minHeight: t.layout.minTouch,
        opacity: disabled ? 0.5 : 1,
        borderRadius: t.radius.sm,
        ...focusRing(t, s as InteractionState),
      })}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Label variant="label">{label}</Label>
        {hint !== undefined && (
          <Label variant="caption" muted>
            {hint}
          </Label>
        )}
      </View>
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Switch
          value={value}
          disabled={disabled}
          trackColor={{ false: t.colors.control, true: t.colors.primary }}
          thumbColor={Platform.OS === "android" ? t.colors.onPrimary : undefined}
          {...webColors}
        />
      </View>
    </Pressable>
  );
}

/** Small coloured status label (severity, connection, simulator). */
export function Badge({
  text,
  tone = "info",
  icon,
}: {
  text: string;
  tone?: Tone | "neutral";
  icon?: IconName;
}) {
  const t = useTheme();
  const c = toneColors(t)[tone];
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        alignSelf: "flex-start",
        backgroundColor: c.bg,
        borderRadius: t.radius.pill,
        paddingHorizontal: t.spacing.sm,
        paddingVertical: 2,
      }}
    >
      {icon && <Ionicons name={icon} size={14} color={c.fg} accessibilityElementsHidden />}
      <Text style={{ ...t.typography.caption, fontWeight: "600", color: c.fg }}>{text}</Text>
    </View>
  );
}

/** Key–value line inside a card (adapter, protocol, VIN, ...). */
export function InfoRow({ label, value }: { label: string; value: ReactNode }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: "row", gap: t.spacing.md, alignItems: "flex-start" }}>
      <Label variant="caption" muted style={{ width: 104, paddingTop: 2 }}>
        {label}
      </Label>
      <View style={{ flex: 1 }}>{typeof value === "string" ? <Label>{value}</Label> : value}</View>
    </View>
  );
}

/** Segmented choice, e.g. language or theme. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  accessibilityLabel,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange(value: T): void;
  accessibilityLabel?: string;
}) {
  const t = useTheme();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={accessibilityLabel}
      style={{
        flexDirection: "row",
        padding: 4,
        gap: 4,
        borderRadius: t.radius.md,
        backgroundColor: t.colors.background,
        borderWidth: 1,
        borderColor: t.colors.border,
      }}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityState={{ selected: active, checked: active }}
            onPress={() => onChange(o.value)}
            style={(s) => {
              const st = s as InteractionState;
              return {
                flex: 1,
                minHeight: 40,
                justifyContent: "center",
                alignItems: "center",
                borderRadius: t.radius.sm,
                backgroundColor: active ? t.colors.primary : st.hovered ? t.colors.surface : "transparent",
                ...focusRing(t, st),
              };
            }}
          >
            <Text
              style={{
                ...t.typography.label,
                fontWeight: active ? "600" : "500",
                color: active ? t.colors.onPrimary : t.colors.text,
              }}
            >
              {o.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Selectable chip (multi-select lists such as live-data parameters). */
export function Chip({
  label,
  selected,
  onPress,
  disabled = false,
}: {
  label: string;
  selected: boolean;
  onPress(): void;
  disabled?: boolean;
}) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={(s) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 40,
        paddingHorizontal: t.spacing.md,
        borderRadius: t.radius.pill,
        borderWidth: 1,
        borderColor: selected ? t.colors.primary : t.colors.border,
        backgroundColor: selected ? t.colors.primarySoft : t.colors.background,
        opacity: disabled ? 0.5 : 1,
        ...focusRing(t, s as InteractionState),
      })}
    >
      {selected && (
        <Ionicons name="checkmark" size={16} color={t.colors.primary} accessibilityElementsHidden />
      )}
      <Text
        style={{
          ...t.typography.caption,
          fontWeight: "600",
          color: selected ? t.colors.primary : t.colors.text,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** A big number with its label: live values, battery voltage, speed. Lays out in a wrapping grid. */
export function StatTile({
  label,
  value,
  unit,
  icon,
  tone,
}: {
  label: string;
  value: string;
  unit?: string;
  icon?: IconName;
  tone?: Tone;
}) {
  const t = useTheme();
  const accent = tone ? toneColors(t)[tone].fg : t.colors.primary;
  return (
    <View
      accessible
      accessibilityLabel={`${label}: ${value}${unit ? ` ${unit}` : ""}`}
      style={{
        flexGrow: 1,
        flexBasis: 150,
        backgroundColor: t.colors.surface,
        borderColor: t.colors.border,
        borderWidth: 1,
        borderRadius: t.radius.lg,
        padding: t.spacing.md,
        gap: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {icon && <Ionicons name={icon} size={16} color={accent} accessibilityElementsHidden />}
        <Label variant="caption" muted style={{ flex: 1 }}>
          {label}
        </Label>
      </View>
      <Text
        style={{
          // Numbers big; words (a state such as "Standby") at heading size so they do not break mid-word.
          ...(/^[-+]?[\d.,]+$/.test(value) ? t.typography.title : t.typography.heading),
          color: t.colors.text,
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
        {unit ? <Text style={{ ...t.typography.caption, color: t.colors.textMuted }}> {unit}</Text> : null}
      </Text>
    </View>
  );
}

/** Wrapping grid for StatTile. */
export function StatGrid({ children }: { children: ReactNode }) {
  const t = useTheme();
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: t.spacing.sm }}>{children}</View>;
}
