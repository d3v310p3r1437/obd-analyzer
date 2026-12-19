// Build-time configuration. EXPO_PUBLIC_* variables are inlined by Expo at build time.

/**
 * Writes to a real vehicle (clear DTCs) are allowed only in builds made with
 * EXPO_PUBLIC_OBDA_LIVE=1 — the app-side equivalent of OBDA_LIVE (CLAUDE.md hard rule 1).
 * The simulator connection (P1-18) is always allowed.
 */
export const LIVE_WRITES_ENABLED = process.env.EXPO_PUBLIC_OBDA_LIVE === "1";

/**
 * Backend base URL, e.g. https://api.example.mn (https only; plain http only to localhost/10.0.2.2).
 * Unset by default: the AI diagnosis then answers from the on-device knowledge base only, and sign-in
 * and the T2 device screens show "server not configured". Even when set, the backend is asked only
 * with a signed-in session token (phone OTP sign-in, src/auth).
 */
export const API_URL: string | undefined = process.env.EXPO_PUBLIC_API_URL;
