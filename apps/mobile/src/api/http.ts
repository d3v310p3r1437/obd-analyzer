// A small JSON client for the backend API (apps/backend, `/v1/...`). Every response body is checked with
// a zod schema before the app sees it; every failure becomes an `ApiError` with a stable code. Requests
// time out, can be cancelled with an AbortSignal and never log their URL, body, phone numbers or tokens.

import { z } from "zod";
import { parseApiBaseUrl } from "./base-url";
import { BEARER_TOKEN_RE } from "./session-token";

export type ApiErrorCode =
  /** The build has no usable EXPO_PUBLIC_API_URL. */
  | "not_configured"
  /** The call needs a signed-in session and there is none. */
  | "no_session"
  | "network"
  | "timeout"
  /** Cancelled by the caller's AbortSignal. */
  | "aborted"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "bad_request"
  /** 503: the server is up but a dependency is not configured or not reachable (SMS, CA, ...). */
  | "unavailable"
  | "server"
  | "invalid_response";

export class ApiError extends Error {
  readonly status: number | undefined;
  /** The backend's machine-readable code (`{ error: { code } }`), e.g. `invalid_claim`. */
  readonly serverCode: string | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    readonly code: ApiErrorCode,
    details: { status?: number; serverCode?: string; retryAfterSeconds?: number } = {},
  ) {
    // The message carries no URL, body or token, so it is safe to log.
    super(`api request failed: ${code}${details.status !== undefined ? ` (${details.status})` : ""}`);
    this.name = "ApiError";
    this.status = details.status;
    this.serverCode = details.serverCode;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

export function isApiError(err: unknown, code?: ApiErrorCode): err is ApiError {
  return err instanceof ApiError && (code === undefined || err.code === code);
}

// --- transport -----------------------------------------------------------------------------------------

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HttpResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}

/** The subset of `fetch` the client uses (injectable for tests). */
export type HttpFetch = (
  url: string,
  init: { method: HttpMethod; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<HttpResponse>;

/** Access tokens for authenticated calls (the session store implements it). */
export interface AccessTokenSource {
  getAccessToken(): Promise<string | null>;
  /** The server refused this token (401): forget it so the next call refreshes. */
  invalidateAccessToken?(token: string): void;
}

export const DEFAULT_TIMEOUT_MS = 15_000;

export interface ApiClientOptions {
  /** Raw EXPO_PUBLIC_API_URL; validated with parseApiBaseUrl. */
  apiUrl: string | undefined | null;
  fetch: HttpFetch;
  tokens?: AccessTokenSource;
  timeoutMs?: number;
}

export type Query = Record<string, string | number | boolean | undefined>;

export interface RequestSpec {
  method: HttpMethod;
  /** Path below the base URL, starting with "/v1/". Dynamic segments must go through `pathSegment`. */
  path: string;
  query?: Query;
  body?: unknown;
  /** `true`: bearer token from `tokens`; a string: that token; `false`/absent: no Authorization header. */
  auth?: boolean | string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Server-checked step-up proof (`<challengeId>.<signature>`), sent as `X-Obda-Step-Up`. */
  stepUpProof?: string;
}

/** Shape of a step-up proof; anything else is never put into a header. */
export const STEP_UP_PROOF_RE = /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{86}$/;

export interface ApiClient {
  /** The validated base URL; null when the build has none (every call then fails with not_configured). */
  readonly baseUrl: string | null;
  /** A JSON response, checked with `schema`. */
  request<T>(spec: RequestSpec & { schema: z.ZodType<T> }): Promise<T>;
  /** An endpoint answering 204 No Content (any body is ignored). */
  requestNoContent(spec: RequestSpec): Promise<void>;
}

/** Encodes one path segment (e.g. a device id) so it cannot change the path. */
export function pathSegment(value: string): string {
  if (value.length === 0 || value === "." || value === "..") throw new ApiError("bad_request");
  return encodeURIComponent(value);
}

export function buildQuery(query: Query | undefined): string {
  if (!query) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

const errorBodySchema = z.object({
  error: z.object({ code: z.string().regex(/^[a-z0-9_]{1,64}$/) }),
});

export function statusToCode(status: number): ApiErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status === 503) return "unavailable";
  if (status >= 400 && status < 500) return "bad_request";
  return "server";
}

function retryAfter(res: HttpResponse): number | undefined {
  const raw = res.headers?.get("retry-after") ?? null;
  if (raw === null || !/^\d{1,6}$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

async function errorFrom(res: HttpResponse): Promise<ApiError> {
  let serverCode: string | undefined;
  try {
    const parsed = errorBodySchema.safeParse(await res.json());
    if (parsed.success) serverCode = parsed.data.error.code;
  } catch {
    // No JSON body: the status alone decides.
  }
  const retryAfterSeconds = retryAfter(res);
  return new ApiError(statusToCode(res.status), {
    status: res.status,
    ...(serverCode !== undefined ? { serverCode } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  });
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const baseUrl = parseApiBaseUrl(options.apiUrl);
  const defaultTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function send(spec: RequestSpec, token: string | null): Promise<HttpResponse> {
    if (baseUrl === null) throw new ApiError("not_configured");
    if (!spec.path.startsWith("/v1/")) throw new ApiError("bad_request");
    if (spec.signal?.aborted) throw new ApiError("aborted");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (spec.stepUpProof !== undefined) {
      if (!STEP_UP_PROOF_RE.test(spec.stepUpProof)) throw new ApiError("bad_request");
      headers["X-Obda-Step-Up"] = spec.stepUpProof;
    }
    let body: string | undefined;
    if (spec.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(spec.body);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, spec.timeoutMs ?? defaultTimeout);
    const onAbort = () => controller.abort();
    spec.signal?.addEventListener("abort", onAbort);
    try {
      return await options.fetch(`${baseUrl}${spec.path}${buildQuery(spec.query)}`, {
        method: spec.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      });
    } catch {
      if (spec.signal?.aborted) throw new ApiError("aborted");
      throw new ApiError(timedOut ? "timeout" : "network");
    } finally {
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
    }
  }

  async function tokenFor(spec: RequestSpec): Promise<string | null> {
    if (spec.auth === undefined || spec.auth === false) return null;
    const token =
      typeof spec.auth === "string"
        ? spec.auth
        : ((await options.tokens?.getAccessToken().catch(() => null)) ?? null);
    if (token === null || !BEARER_TOKEN_RE.test(token)) throw new ApiError("no_session");
    return token;
  }

  async function exchange(spec: RequestSpec): Promise<HttpResponse> {
    if (baseUrl === null) throw new ApiError("not_configured");
    let token = await tokenFor(spec);
    let res = await send(spec, token);
    // An access token can expire between the check and the server: refresh once and retry.
    if (res.status === 401 && spec.auth === true && token !== null && options.tokens?.invalidateAccessToken) {
      options.tokens.invalidateAccessToken(token);
      const fresh = await tokenFor(spec).catch(() => null);
      if (fresh !== null && fresh !== token) {
        token = fresh;
        res = await send(spec, token);
      }
    }
    if (!res.ok) throw await errorFrom(res);
    return res;
  }

  async function request<T>(spec: RequestSpec & { schema: z.ZodType<T> }): Promise<T> {
    const res = await exchange(spec);
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      if (spec.signal?.aborted) throw new ApiError("aborted");
      throw new ApiError("invalid_response", { status: res.status });
    }
    const parsed = spec.schema.safeParse(json);
    if (!parsed.success) throw new ApiError("invalid_response", { status: res.status });
    return parsed.data;
  }

  return {
    baseUrl,
    request,
    async requestNoContent(spec) {
      await exchange(spec);
    },
  };
}
