/**
 * CORS for a web/PWA build served from another origin than the API (CORS_ALLOWED_ORIGINS). Only the exact
 * listed origins get CORS headers; any other origin gets none, so the browser keeps its same-origin rule.
 * Requests authenticate with `Authorization: Bearer`, never cookies: no credentials are allowed.
 */

/** Request headers the app sends (src/api/http.ts, ai/clients.ts in apps/mobile). */
export const CORS_ALLOWED_HEADERS = "Authorization, Content-Type, X-Obda-Step-Up";
export const CORS_ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE";
/** Response headers the app reads (rate-limit answers). */
export const CORS_EXPOSED_HEADERS = "Retry-After";
export const CORS_MAX_AGE_SECONDS = 600;

export interface CorsRequestLike {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface CorsResponseLike {
  setHeader(name: string, value: string): unknown;
  status(code: number): CorsResponseLike;
  end(): unknown;
}

export function corsMiddleware(allowedOrigins: readonly string[]) {
  const allowed = new Set(allowedOrigins);
  return (req: CorsRequestLike, res: CorsResponseLike, next: () => void): void => {
    if (allowed.size === 0) return next();
    // Answers differ by Origin: shared caches must not mix them (responses are no-store anyway).
    res.setHeader("Vary", "Origin");
    const origin = req.headers.origin;
    if (typeof origin !== "string" || !allowed.has(origin)) return next();
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS);
    const preflight =
      req.method === "OPTIONS" && typeof req.headers["access-control-request-method"] === "string";
    if (!preflight) return next();
    res.setHeader("Access-Control-Allow-Methods", CORS_ALLOWED_METHODS);
    res.setHeader("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS);
    res.setHeader("Access-Control-Max-Age", String(CORS_MAX_AGE_SECONDS));
    res.status(204).end();
  };
}
