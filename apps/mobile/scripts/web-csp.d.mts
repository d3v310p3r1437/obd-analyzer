/** The origin of EXPO_PUBLIC_API_URL for the web build's connect-src, or null when unset. Throws if invalid. */
export function apiOriginOf(raw: string | undefined | null): string | null;
/** The CSP <meta> of `html` with connect-src limited to 'self', `apiOrigin` and the loopback simulator. */
export function restrictConnectSrc(html: string, apiOrigin: string | null): string;
