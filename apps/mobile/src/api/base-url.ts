// Backend base URL (EXPO_PUBLIC_API_URL) validation, shared by every backend client in the app
// (AI diagnosis, sign-in, telematics devices).

/** Hosts that may use plain http (development against a local backend or the Android emulator's host). */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "10.0.2.2", "[::1]"]);
const BASE_URL_RE = /^(https?):\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;

/**
 * Validates EXPO_PUBLIC_API_URL. Null when unset or unusable: https only, except plain http to a local
 * development host. No credentials, query or fragment. Trailing slashes are removed.
 */
export function parseApiBaseUrl(raw: string | undefined | null): string | null {
  const value = raw?.trim() ?? "";
  if (value.length === 0) return null;
  const m = BASE_URL_RE.exec(value);
  if (!m) return null;
  const scheme = m[1];
  const host = (m[2] ?? "").toLowerCase();
  if (scheme === "http" && !LOCAL_HOSTS.has(host)) return null;
  return value.replace(/\/+$/, "");
}
