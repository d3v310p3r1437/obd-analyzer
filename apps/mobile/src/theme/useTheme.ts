import { useColorScheme } from "react-native";
import { useSettings } from "../store/settings";
import { colors, layout, radius, spacing, typography, type ColorScheme } from "./tokens";

export function useTheme() {
  const system = useColorScheme();
  const preference = useSettings((s) => s.theme);
  const scheme: ColorScheme = preference === "system" ? (system === "dark" ? "dark" : "light") : preference;
  return { scheme, colors: colors[scheme], spacing, radius, typography, layout };
}
