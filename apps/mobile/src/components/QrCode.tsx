import { Canvas, Path, Rect, Skia } from "@shopify/react-native-skia";
import { useMemo } from "react";
import { View } from "react-native";
import { qrMatrix } from "../engineering/qr-matrix";
import { useTheme } from "../theme/useTheme";

/** Quiet zone around the symbol, in modules (ISO/IEC 18004 asks for 4). */
const QUIET = 4;

/** QR code drawn with react-native-skia (no extra native module). Always dark on light. */
export function QrCode({ text, size, label }: { text: string; size: number; label: string }) {
  const theme = useTheme();
  const { path, side } = useMemo(() => {
    const m = qrMatrix(text);
    // Whole-pixel modules keep the edges sharp for scanners.
    const cell = Math.max(1, Math.floor(size / (m.size + QUIET * 2)));
    const p = Skia.PathBuilder.Make();
    m.dark.forEach((dark, i) => {
      if (!dark) return;
      const row = Math.floor(i / m.size);
      const col = i % m.size;
      p.addRect(Skia.XYWHRect((col + QUIET) * cell, (row + QUIET) * cell, cell, cell));
    });
    return { path: p.detach(), side: cell * (m.size + QUIET * 2) };
  }, [text, size]);

  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} style={{ alignSelf: "center" }}>
      <Canvas style={{ width: side, height: side }}>
        <Rect x={0} y={0} width={side} height={side} color={theme.colors.qrLight} />
        <Path path={path} color={theme.colors.qrDark} />
      </Canvas>
    </View>
  );
}
