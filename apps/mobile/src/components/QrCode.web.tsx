// Web build of ./QrCode.tsx: the same symbol as inline SVG. Always dark on light.
import { useMemo } from "react";
import { View } from "react-native";
import { qrMatrix } from "../engineering/qr-matrix";
import { useTheme } from "../theme/useTheme";

const QUIET = 4;

export function QrCode({ text, size, label }: { text: string; size: number; label: string }) {
  const theme = useTheme();
  const { d, side } = useMemo(() => {
    const m = qrMatrix(text);
    const cell = Math.max(1, Math.floor(size / (m.size + QUIET * 2)));
    const parts: string[] = [];
    m.dark.forEach((dark, i) => {
      if (!dark) return;
      const row = Math.floor(i / m.size);
      const col = i % m.size;
      parts.push(`M${(col + QUIET) * cell} ${(row + QUIET) * cell}h${cell}v${cell}h-${cell}z`);
    });
    return { d: parts.join(""), side: cell * (m.size + QUIET * 2) };
  }, [text, size]);

  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} style={{ alignSelf: "center" }}>
      <svg width={side} height={side} shapeRendering="crispEdges" aria-hidden="true">
        <rect x={0} y={0} width={side} height={side} fill={theme.colors.qrLight} />
        <path d={d} fill={theme.colors.qrDark} />
      </svg>
    </View>
  );
}
