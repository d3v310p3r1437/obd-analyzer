// Safe-area insets (notch, home indicator) for screen padding. Native: from react-native-safe-area-context.
// The web build (./safe-area.web.ts) reads the browser's CSS env(safe-area-inset-*) values instead, because
// Expo Router 58 gives the web zero insets through that library.
export { useSafeAreaInsets } from "react-native-safe-area-context";
