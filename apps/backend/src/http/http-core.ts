import type { z } from "zod";
import type { AuthContext } from "../auth/session-service.js";
import { ApiError, unauthorized } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";

/**
 * Framework-independent HTTP helpers: input validation, bearer tokens, and the mapping of errors to
 * responses. The NestJS layer (src/nest/) only calls these, so the behaviour is unit-tested without it.
 */

/** Largest accepted request body (JSON). Report content alone is limited to 256 KiB. */
export const MAX_REQUEST_BODY_BYTES = 512 * 1024;

/** The parts of an incoming request the API reads. Matches Express/Nest requests structurally. */
export interface HttpRequestLike {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | undefined } | undefined;
  /** Set by the auth guard after the access token was verified. */
  auth?: AuthContext;
}

/** The parts of an outgoing response the error handlers use. Matches Express responses structurally. */
export interface HttpResponseLike {
  headersSent?: boolean;
  status(code: number): HttpResponseLike;
  setHeader(name: string, value: string): unknown;
  json(body: unknown): unknown;
}

export interface ErrorResponse {
  status: number;
  headers: Record<string, string>;
  body: { error: { code: string; message?: string } };
}

/**
 * Validates untrusted input with a zod schema. On failure the message lists field paths and issue codes
 * only, never the submitted values.
 */
export function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const problems = result.error.issues
    .slice(0, 10)
    .map((issue) => `${issue.path.map(String).join(".") || "(body)"}: ${issue.code}`);
  throw new ApiError(400, "invalid_request", problems.join("; "));
}

/** First value of a header that may arrive as a list. */
export function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Extracts the token from `Authorization: Bearer <token>`; 401 when absent or malformed. */
export function bearerToken(authorization: string | undefined): string {
  if (authorization === undefined) throw unauthorized();
  const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(authorization.trim());
  if (!match?.[1]) throw unauthorized();
  return match[1];
}

/** The authenticated caller set by the guard. Throws if a route was reached without one. */
export function authOf(req: HttpRequestLike): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

const STATUS_CODES: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  429: "rate_limited",
};

/** A generic, detail-free response for a client error status (4xx) raised by the framework. */
export function statusResponse(status: number): ErrorResponse {
  const known = STATUS_CODES[status];
  if (status >= 400 && status < 500) {
    return { status, headers: {}, body: { error: { code: known ?? "bad_request" } } };
  }
  return { status: 500, headers: {}, body: { error: { code: "internal_error" } } };
}

/**
 * Maps any thrown value to a response. Only `ApiError`s (whose messages are written to be safe) show a
 * message; client errors from the body parser (too large, malformed JSON) get a generic code; everything
 * else becomes a bare 500 and is logged by error name only. Stack traces never reach clients.
 */
export function toErrorResponse(err: unknown, logger: Logger): ErrorResponse {
  if (err instanceof ApiError) {
    const headers: Record<string, string> = {};
    if (err.retryAfterSeconds !== undefined) headers["Retry-After"] = String(err.retryAfterSeconds);
    const error: ErrorResponse["body"]["error"] = { code: err.code };
    if (err.message !== err.code) error.message = err.message;
    return { status: err.status, headers, body: { error } };
  }
  const parserStatus = bodyParserStatus(err);
  if (parserStatus !== null) {
    if (parserStatus === 413)
      return { status: 413, headers: {}, body: { error: { code: "payload_too_large" } } };
    return statusResponse(parserStatus === 415 ? 415 : 400);
  }
  logger.error("unhandled error", { error: err instanceof Error ? err.name : typeof err });
  return { status: 500, headers: {}, body: { error: { code: "internal_error" } } };
}

/** body-parser/http-errors style errors: `expose: true` and a 4xx `status`. */
function bodyParserStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const e = err as { expose?: unknown; status?: unknown; statusCode?: unknown };
  const status = typeof e.status === "number" ? e.status : e.statusCode;
  if (e.expose === true && typeof status === "number" && status >= 400 && status < 500) return status;
  return null;
}

export function sendError(res: HttpResponseLike, response: ErrorResponse): void {
  if (res.headersSent === true) return;
  for (const [name, value] of Object.entries(response.headers)) res.setHeader(name, value);
  res.status(response.status).json(response.body);
}
