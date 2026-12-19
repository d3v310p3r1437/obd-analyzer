// Where an AI diagnosis comes from. Two providers behind one interface:
//  - offline (default): the on-device knowledge base through @obda/diag-ai's static path (PLAN §6.4
//    "Offline үед KB-ийн статик хариулт"); no network.
//  - remote: the backend's POST /v1/ai/diagnose, only when EXPO_PUBLIC_API_URL is set and a signed-in
//    session supplies an access token. Its answer is checked with the shared zod schema.
// A failed remote call falls back to the offline answer, and the outcome says so.

import { DiagnosisService, diagnosisSchema, type Diagnosis, type DiagnosisRequest } from "@obda/diag-ai";
import { parseApiBaseUrl } from "../api/base-url";
import { BEARER_TOKEN_RE, type SessionTokenProvider } from "../api/session-token";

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

// The token provider and the base URL check are shared with the other backend clients (src/api).
export { noSessionTokenProvider, type SessionTokenProvider } from "../api/session-token";
export { parseApiBaseUrl } from "../api/base-url";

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
      if (token === null || !BEARER_TOKEN_RE.test(token)) throw new RemoteDiagnosisError("no_session");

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
