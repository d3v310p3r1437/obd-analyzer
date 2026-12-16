/**
 * Errors that are safe to show to API clients. Anything else becomes a generic 500 with no details.
 * `code` is a stable machine-readable string; `message` must never contain user data or secrets.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(status: number, code: string, message?: string, options?: { retryAfterSeconds?: number }) {
    super(message ?? code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

export const badRequest = (code: string, message?: string) => new ApiError(400, code, message);
export const unauthorized = (code = "unauthorized") => new ApiError(401, code);
export const notFound = (code = "not_found") => new ApiError(404, code);
export const conflict = (code: string, message?: string) => new ApiError(409, code, message);
export const tooManyRequests = (retryAfterSeconds: number) =>
  new ApiError(429, "rate_limited", undefined, {
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)),
  });
