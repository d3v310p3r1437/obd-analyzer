// Web build of ./safe-area.ts. Expo Router 58 gives the web zero insets through react-native-safe-area-context,
// so the installed app (PWA) on a phone with a notch or a home indicator would draw under them. The page sets
// viewport-fit=cover (public/index.html), so the browser reports the insets as CSS env(safe-area-inset-*):
// this reads them from a hidden element, again after each resize or rotation.
import { useEffect, useState } from "react";
import { type EdgeInsets, insetsFromPadding } from "./safe-area-values";

const ZERO: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function readInsets(): EdgeInsets {
  const doc = globalThis.document as Document | undefined;
  if (!doc?.body || typeof globalThis.getComputedStyle !== "function") return ZERO;
  const probe = doc.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    "position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;" +
    "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);";
  doc.body.appendChild(probe);
  try {
    return insetsFromPadding(globalThis.getComputedStyle(probe));
  } finally {
    probe.remove();
  }
}

const same = (a: EdgeInsets, b: EdgeInsets) =>
  a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;

export function useSafeAreaInsets(): EdgeInsets {
  const [insets, setInsets] = useState(readInsets);
  useEffect(() => {
    const update = () => {
      const next = readInsets();
      setInsets((prev) => (same(prev, next) ? prev : next));
    };
    update();
    globalThis.addEventListener("resize", update);
    globalThis.addEventListener("orientationchange", update);
    return () => {
      globalThis.removeEventListener("resize", update);
      globalThis.removeEventListener("orientationchange", update);
    };
  }, []);
  return insets;
}
