// Build-time configuration. EXPO_PUBLIC_* variables are inlined by Expo at build time.

/**
 * Writes to a real vehicle (clear DTCs) are allowed only in builds made with
 * EXPO_PUBLIC_OBDA_LIVE=1 — the app-side equivalent of OBDA_LIVE (CLAUDE.md hard rule 1).
 * The simulator connection (P1-18) is always allowed.
 */
export const LIVE_WRITES_ENABLED = process.env.EXPO_PUBLIC_OBDA_LIVE === "1";

/**
 * Backend base URL for the AI diagnosis (P2-08), e.g. https://api.example.mn. Unset by default: the app
 * then answers from the on-device knowledge base only. Even when set, the backend is asked only with a
 * signed-in session token (mobile login does not exist yet; OWNER-ACTIONS §6).
 */
export const API_URL: string | undefined = process.env.EXPO_PUBLIC_API_URL;
