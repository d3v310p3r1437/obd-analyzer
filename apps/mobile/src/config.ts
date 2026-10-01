// Build-time configuration. EXPO_PUBLIC_* variables are inlined by Expo at build time.

/**
 * Writes to a real vehicle (clear DTCs) are allowed only in builds made with
 * EXPO_PUBLIC_OBDA_LIVE=1 — the app-side equivalent of OBDA_LIVE (CLAUDE.md hard rule 1).
 * The simulator connection (P1-18) is always allowed.
 */
export const LIVE_WRITES_ENABLED = process.env.EXPO_PUBLIC_OBDA_LIVE === "1";
