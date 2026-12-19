// The map behind an interface. Default: a static view without tiles or an API key (coordinates, the
// point's place inside Mongolia's outline box, "open in maps" links). A real map (react-native-maps,
// MapLibre + a tile provider) is an owner decision (docs/OWNER-ACTIONS.md §5 "P3-07"); it plugs in with
// setMapViewComponent() and receives the same props.

import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Linking, Platform, Pressable, Text, View } from "react-native";
import { Label } from "../components/ui";
import { useTheme } from "../theme/useTheme";
import { buildMapLinks, formatCoordinates, positionInBox, toDegrees, type PositionE7 } from "./links";

export interface MapViewProps {
  position: PositionE7;
  /** When the position was measured (epoch ms), for the caption. */
  at: number | null;
}

export type MapViewComponent = ComponentType<MapViewProps>;

let provider: MapViewComponent | null = null;

/** Installs a map provider (OWNER-ACTIONS: map provider decision). */
export function setMapViewComponent(component: MapViewComponent | null): void {
  provider = component;
}

export function MapView(props: MapViewProps) {
  const Provider = provider ?? StaticMapView;
  return <Provider {...props} />;
}

const pct = (fraction: number) => `${fraction * 100}%` as const;

const platform = Platform.OS === "android" ? "android" : Platform.OS === "ios" ? "ios" : "web";

function LinkButton({ title, url }: { title: string; url: string }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="link"
      onPress={() => void Linking.openURL(url).catch(() => undefined)}
      style={({ pressed }) => ({
        borderColor: t.colors.primary,
        borderWidth: 1,
        borderRadius: t.radius.sm,
        paddingVertical: t.spacing.sm,
        paddingHorizontal: t.spacing.md,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Text style={{ ...t.typography.caption, color: t.colors.primary, fontWeight: "600" }}>{title}</Text>
    </Pressable>
  );
}

/** No tiles, no network: where the point lies in Mongolia's bounding box, its coordinates and links. */
export function StaticMapView({ position, at }: MapViewProps) {
  const { t } = useTranslation();
  const theme = useTheme();
  const degrees = toDegrees(position);
  const links = buildMapLinks(position, platform);
  if (degrees === null || links === null) return <Label muted>{t("map.invalid")}</Label>;
  const inBox = positionInBox(degrees);
  const size = { width: "100%" as const, aspectRatio: 2 };
  const dot = 14;

  return (
    <View style={{ gap: theme.spacing.sm }}>
      <View
        accessible
        accessibilityLabel={t("map.a11y", { coords: formatCoordinates(degrees) })}
        style={{
          ...size,
          borderRadius: theme.radius.sm,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.background,
          overflow: "hidden",
        }}
      >
        {/* A plain grid: 4 × 2 cells. */}
        {[0.25, 0.5, 0.75].map((x) => (
          <View
            key={`v${x}`}
            style={{
              position: "absolute",
              left: pct(x),
              top: 0,
              bottom: 0,
              width: 1,
              backgroundColor: theme.colors.border,
            }}
          />
        ))}
        <View
          style={{
            position: "absolute",
            top: "50%",
            left: 0,
            right: 0,
            height: 1,
            backgroundColor: theme.colors.border,
          }}
        />
        {inBox ? (
          <View
            style={{
              position: "absolute",
              left: pct(inBox.x),
              top: pct(inBox.y),
              width: dot,
              height: dot,
              marginLeft: -dot / 2,
              marginTop: -dot / 2,
              borderRadius: dot / 2,
              backgroundColor: theme.colors.severityCritical,
              borderWidth: 2,
              borderColor: theme.colors.surface,
            }}
          />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <Label variant="caption" muted>
              {t("map.outside")}
            </Label>
          </View>
        )}
        <View style={{ position: "absolute", left: theme.spacing.sm, bottom: theme.spacing.xs }}>
          <Label variant="caption" muted>
            {t("map.boxCaption")}
          </Label>
        </View>
      </View>
      <Label>{formatCoordinates(degrees)}</Label>
      {at !== null && (
        <Label variant="caption" muted>
          {t("map.measuredAt", { time: new Date(at).toLocaleString() })}
        </Label>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm }}>
        <LinkButton title={t("map.openInMaps")} url={links.native} />
        {links.web !== links.native && <LinkButton title={t("map.openOsm")} url={links.web} />}
      </View>
      <Label variant="caption" muted>
        {t("map.privacy")}
      </Label>
    </View>
  );
}
