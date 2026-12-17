// Where an AI diagnosis comes from. Two providers behind one interface:
//  - offline (default): the on-device knowledge base through @obda/diag-ai's static path (PLAN §6.4
//    "Offline үед KB-ийн статик хариулт"); no network.
//  - remote: the backend's POST /v1/ai/diagnose, only when EXPO_PUBLIC_API_URL is set and a signed-in
//    session supplies an access token. Its answer is checked with the shared zod schema.
// A failed remote call falls back to the offline answer, and the outcome says so.

import { DiagnosisService, diagnosisSchema, type Diagnosis, type DiagnosisRequest } from "@obda/diag-ai";

export type DiagnosisSource = "offline" | "remote";

export interface DiagnoseOptions {
  signal?: AbortSignal;
}

export interface DiagnosisClient {
  readonly source: DiagnosisSource;
  /** Resolves with a schema-valid diagnosis or rejects. */
  diagnose(request: DiagnosisRequest, options?: DiagnoseOptions): Promise<Diagnosis>;
}

// --- offline -----------------------------------------------------------------------------------------

/**
 * The knowledge-base answer computed on the device. Uses only the root export of @obda/diag-ai (no Node
 * modules, no language model): retrieval, the static draft and the same safety rules as the server.
 * The service (and its in-memory vector index) is built on first use.
 */
export function createOfflineClient(kb: { entries: readonly unknown[]; version: string }): DiagnosisClient {
  let service: DiagnosisService | null = null;
  return {
    source: "offline",
    async diagnose(request) {
      service ??= new DiagnosisService({ kbEntries: kb.entries, kbVersion: kb.version });
      const { diagnosis } = await service.diagnose(request);
      return diagnosis;
    },
  };
}

// --- remote ------------------------------------------------------------------------------------------

/**
 * Supplies the backend access token (P2-07 OTP login). The app has no login yet, so the default returns
 * null and the remote client stays unused. Replace it when mobile sign-in exists (OWNER-ACTIONS §6).
 */
export interface SessionTokenProvider {
  getAccessToken(): Promise<string | null>;
}

export const noSessionTokenProvider: SessionTokenProvider = {
  getAccessToken: () => Promise.resolve(null),
};

export type RemoteErrorCode =
  | "no_session"
  | "unauthorized"
  | "rate_limited"
  | "bad_request"
  | "server"
  | "network"
  | "timeout"
  | "invalid_response";

export class RemoteDiagnosisError extends Error {
  constructor(readonly code: RemoteErrorCode) {
    super(`remote diagnosis failed: ${code}`);
    this.name = "RemoteDiagnosisError";
  }
}

export interface HttpResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<HttpResponseLike>;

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

/** Same token syntax the backend accepts in `Authorization: Bearer <token>`. */
const TOKEN_RE = /^[A-Za-z0-9._~+/-]+=*$/;

/** Default 75 s: the server itself answers from the KB after its 60 s model limit. */
export const REMOTE_TIMEOUT_MS = 75_000;

function statusError(status: number): RemoteErrorCode {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 413 || status === 422) return "bad_request";
  return "server";
}

export function createRemoteClient(options: {
  baseUrl: string;
  tokens: SessionTokenProvider;
  fetch: FetchLike;
  timeoutMs?: number;
}): DiagnosisClient {
  const url = `${options.baseUrl}/v1/ai/diagnose`;
  const timeoutMs = options.timeoutMs ?? REMOTE_TIMEOUT_MS;
  return {
    source: "remote",
    async diagnose(request, opts = {}) {
      const token = await options.tokens.getAccessToken().catch(() => null);
      if (token === null || !TOKEN_RE.test(token)) throw new RemoteDiagnosisError("no_session");

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const onAbort = () => controller.abort();
      opts.signal?.addEventListener("abort", onAbort);
      if (opts.signal?.aborted) controller.abort();
      try {
        let res: HttpResponseLike;
        try {
          res = await options.fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(request),
            signal: controller.signal,
          });
        } catch {
          throw new RemoteDiagnosisError(timedOut ? "timeout" : "network");
        }
        if (!res.ok) throw new RemoteDiagnosisError(statusError(res.status));
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          throw new RemoteDiagnosisError(timedOut ? "timeout" : "invalid_response");
        }
        const parsed = diagnosisSchema.safeParse(body);
        if (!parsed.success) throw new RemoteDiagnosisError("invalid_response");
        return parsed.data;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

// --- selection and fallback --------------------------------------------------------------------------

export interface DiagnosisOutcome {
  diagnosis: Diagnosis;
  source: DiagnosisSource;
  /** Why the remote answer was not used; null when it was, or when remote is off / not signed in. */
  remoteError: Exclude<RemoteErrorCode, "no_session"> | null;
}

export type DiagnosisRunner = (request: DiagnosisRequest, signal?: AbortSignal) => Promise<DiagnosisOutcome>;

export class DiagnosisAbortedError extends Error {
  constructor() {
    super("diagnosis cancelled");
    this.name = "DiagnosisAbortedError";
  }
}

/**
 * The remote client when the build has an API URL, otherwise none. A remote client still needs a
 * session token at call time; without one the offline answer is used silently.
 */
export function selectRemoteClient(config: {
  apiUrl: string | undefined | null;
  tokens: SessionTokenProvider;
  fetch: FetchLike;
  timeoutMs?: number;
}): DiagnosisClient | null {
  const baseUrl = parseApiBaseUrl(config.apiUrl);
  if (baseUrl === null) return null;
  return createRemoteClient({
    baseUrl,
    tokens: config.tokens,
    fetch: config.fetch,
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  });
}

/** Remote first (when configured), the on-device answer on any remote failure. */
export function createDiagnosisRunner(clients: {
  offline: DiagnosisClient;
  remote: DiagnosisClient | null;
}): DiagnosisRunner {
  return async (request, signal) => {
    let remoteError: DiagnosisOutcome["remoteError"] = null;
    if (clients.remote) {
      try {
        const diagnosis = await clients.remote.diagnose(request, signal ? { signal } : {});
        return { diagnosis, source: "remote", remoteError: null };
      } catch (err) {
        if (signal?.aborted) throw new DiagnosisAbortedError();
        const code = err instanceof RemoteDiagnosisError ? err.code : "server";
        remoteError = code === "no_session" ? null : code;
      }
    }
    if (signal?.aborted) throw new DiagnosisAbortedError();
    const diagnosis = await clients.offline.diagnose(request, signal ? { signal } : {});
    return { diagnosis, source: "offline", remoteError };
  };
}
