// Signed-in session for the backend (P2-07 OTP login): request a code by SMS, enter it, stay signed in,
// sign out. Logic only; the screens subscribe.
//
// Tokens (apps/backend/src/auth/session-service.ts): a short-lived access token and a refresh token that
// rotates on every use. Presenting an already used refresh token revokes the whole session, so refreshes
// are single-flight: concurrent callers share one refresh. The refresh token is persisted (TokenStorage,
// secure store in the app); the access token lives only in memory and is never put into the store's
// state. Nothing here logs phone numbers, codes or tokens.

import { z } from "zod";
import { createStore } from "zustand";
import type { AuthApi } from "../api/endpoints";
import { ApiError } from "../api/http";
import { REFRESH_TOKEN_RE, type TokenPair } from "../api/schemas";
import { maskPhone, normalizeOtpCode, normalizePhone } from "./phone";
import {
  type SecureRandom,
  type SessionStepUpKey,
  type StepUpKeyStorage,
  newStepUpKeyPair,
  parseStepUpKey,
  serializeStepUpKey,
} from "./step-up-key";
import type { TokenStorage } from "./token-storage";

export type LoginError =
  | "invalid_phone"
  | "phone_not_supported"
  | "invalid_code_format"
  | "wrong_code"
  | "rate_limited"
  | "sms_unavailable"
  | "not_configured"
  | "network"
  | "failed";

export interface LoginState {
  step: "phone" | "code";
  /** Where the code went, masked ("+976****2233"). */
  phoneMasked: string | null;
  codeExpiresAt: number | null;
  /** A new code may be requested from this time on. */
  resendAvailableAt: number | null;
  busy: boolean;
  error: LoginError | null;
  /** With `rate_limited`: seconds the server asked to wait, when it said. */
  retryAfterSeconds: number | null;
}

export interface SessionState {
  status: "loading" | "signed_out" | "signed_in";
  userId: string | null;
  phoneMasked: string | null;
  /** Signed out because the server no longer accepts the session (expired, revoked, signed out elsewhere). */
  expired: boolean;
  login: LoginState;
  /** Restores a saved session; safe to call more than once. */
  init(): Promise<void>;
  requestCode(phone: string): Promise<void>;
  resendCode(): Promise<void>;
  verifyCode(code: string): Promise<void>;
  /** Back to the phone step (cancels a request in flight). */
  editPhone(): void;
  signOut(): Promise<void>;
  /** A valid access token (refreshed when needed), or null when signed out or the server is unreachable. */
  getAccessToken(): Promise<string | null>;
  invalidateAccessToken(token: string): void;
  /**
   * The step-up key enrolled for the current session at sign-in, or null (none enrolled: older server,
   * no CSPRNG, or signed in before this feature). Secret: use it to sign one challenge, never store it.
   * Rejects with `StepUpKeyLockedError` when the phone's prompt guarding the key was cancelled or failed.
   */
  stepUpKey(): Promise<SessionStepUpKey | null>;
}

export interface SessionDeps {
  api: AuthApi;
  storage: TokenStorage;
  now?(): number;
  /** Shown in the user's session list on the server, e.g. "Android". No personal device names. */
  deviceName?: string;
  /** Refresh this long before the access token expires (default 30 s). */
  refreshSkewMs?: number;
  /** Server-checked step-up: where the session key is kept and the CSPRNG to make it. Absent = no key. */
  stepUpKeys?: { storage: StepUpKeyStorage; random: SecureRandom };
  /** Sent at sign-in: the web build says `web` (the server limits such sessions to view and LOCK). */
  client?: "app" | "web";
}

const storedSessionSchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
  refreshToken: z.string().regex(REFRESH_TOKEN_RE),
  refreshTokenExpiresAt: z.number().int().min(0),
  phoneMasked: z.string().max(24).nullable(),
});
type StoredSession = z.infer<typeof storedSessionSchema>;

const initialLogin: LoginState = {
  step: "phone",
  phoneMasked: null,
  codeExpiresAt: null,
  resendAvailableAt: null,
  busy: false,
  error: null,
  retryAfterSeconds: null,
};

function loginError(err: unknown): Pick<LoginState, "error" | "retryAfterSeconds"> {
  if (!(err instanceof ApiError)) return { error: "failed", retryAfterSeconds: null };
  switch (err.code) {
    case "rate_limited":
      return { error: "rate_limited", retryAfterSeconds: err.retryAfterSeconds ?? null };
    case "bad_request":
      if (err.serverCode === "invalid_phone" || err.serverCode === "phone_not_supported") {
        return { error: err.serverCode, retryAfterSeconds: null };
      }
      return { error: "failed", retryAfterSeconds: null };
    case "unauthorized":
      // POST /v1/auth/otp/verify: 401 invalid_code (wrong, expired, used up or no code pending).
      return { error: "wrong_code", retryAfterSeconds: null };
    case "unavailable":
      return { error: "sms_unavailable", retryAfterSeconds: null };
    case "not_configured":
      return { error: "not_configured", retryAfterSeconds: null };
    case "network":
    case "timeout":
      return { error: "network", retryAfterSeconds: null };
    default:
      return { error: "failed", retryAfterSeconds: null };
  }
}

export function createSessionStore(deps: SessionDeps) {
  const now = deps.now ?? Date.now;
  const skew = deps.refreshSkewMs ?? 30_000;

  // Secrets stay in this closure, never in the observable state.
  let stored: StoredSession | null = null;
  let access: { token: string; expiresAt: number } | null = null;
  let pendingPhone: string | null = null;
  let refreshing: Promise<string | null> | null = null;
  let initializing: Promise<void> | null = null;
  let loginController: AbortController | null = null;
  /** Bumped on every sign-in and sign-out: late results of an older session are dropped. */
  let generation = 0;

  return createStore<SessionState>()((set, get) => {
    const signedOut = (expired: boolean) => {
      generation++;
      stored = null;
      access = null;
      set({ status: "signed_out", userId: null, phoneMasked: null, expired, login: initialLogin });
    };

    const persist = async (s: StoredSession) => {
      try {
        await deps.storage.save(JSON.stringify(s));
      } catch {
        // Keep the session for this run; after a restart the user signs in again.
      }
    };

    const forgetStepUpKey = async () => {
      try {
        await deps.stepUpKeys?.storage.clear();
      } catch {
        // The key is useless without its session, which is gone.
      }
    };

    const forget = async () => {
      try {
        await deps.storage.clear();
      } catch {
        // Nothing more to do: the server side is revoked by logout or expiry.
      }
      await forgetStepUpKey();
    };

    const adopt = (pair: TokenPair, base: Pick<StoredSession, "userId" | "phoneMasked">): StoredSession => {
      access = { token: pair.accessToken, expiresAt: pair.accessTokenExpiresAt };
      return {
        v: 1,
        sessionId: pair.sessionId,
        userId: base.userId,
        refreshToken: pair.refreshToken,
        refreshTokenExpiresAt: pair.refreshTokenExpiresAt,
        phoneMasked: base.phoneMasked,
      };
    };

    const refresh = (): Promise<string | null> => {
      refreshing ??= (async () => {
        const gen = generation;
        const current = stored;
        try {
          if (!current) return null;
          if (current.refreshTokenExpiresAt <= now()) {
            await forget();
            if (gen === generation) signedOut(true);
            return null;
          }
          let pair: TokenPair;
          try {
            pair = await deps.api.refresh(current.refreshToken);
          } catch (err) {
            if (err instanceof ApiError && err.code === "unauthorized") {
              // invalid_token / refresh_token_reused: this session is over on the server.
              if (gen === generation) {
                await forget();
                signedOut(true);
              }
            }
            return null; // offline or server trouble: keep the session, try again later
          }
          if (gen !== generation) return null;
          stored = adopt(pair, current);
          await persist(stored);
          return pair.accessToken;
        } finally {
          refreshing = null;
        }
      })();
      return refreshing;
    };

    const ask = async (phoneE164: string) => {
      loginController?.abort();
      const ac = new AbortController();
      loginController = ac;
      set((s) => ({ login: { ...s.login, busy: true, error: null, retryAfterSeconds: null } }));
      try {
        const result = await deps.api.requestOtp(phoneE164, { signal: ac.signal });
        if (loginController !== ac) return;
        pendingPhone = phoneE164;
        const t = now();
        set({
          login: {
            ...initialLogin,
            step: "code",
            phoneMasked: maskPhone(phoneE164),
            codeExpiresAt: t + result.expiresInSeconds * 1000,
            resendAvailableAt: t + result.retryAfterSeconds * 1000,
          },
        });
      } catch (err) {
        if (loginController !== ac || ac.signal.aborted) return;
        set((s) => ({ login: { ...s.login, busy: false, ...loginError(err) } }));
      } finally {
        if (loginController === ac) loginController = null;
      }
    };

    return {
      status: "loading",
      userId: null,
      phoneMasked: null,
      expired: false,
      login: initialLogin,

      init() {
        initializing ??= (async () => {
          let raw: string | null;
          try {
            raw = await deps.storage.load();
          } catch {
            raw = null;
          }
          if (get().status !== "loading") return; // signed in meanwhile
          let parsed: StoredSession | null = null;
          if (raw !== null) {
            try {
              const result = storedSessionSchema.safeParse(JSON.parse(raw));
              parsed = result.success ? result.data : null;
            } catch {
              parsed = null;
            }
          }
          if (parsed === null || parsed.refreshTokenExpiresAt <= now()) {
            if (raw !== null) await forget();
            set({ status: "signed_out", expired: parsed !== null });
            return;
          }
          stored = parsed;
          set({
            status: "signed_in",
            userId: parsed.userId,
            phoneMasked: parsed.phoneMasked,
            expired: false,
          });
        })();
        return initializing;
      },

      async requestCode(phone) {
        const normalized = normalizePhone(phone);
        if (!normalized.ok) {
          set((s) => ({ login: { ...s.login, error: normalized.reason, retryAfterSeconds: null } }));
          return;
        }
        await ask(normalized.e164);
      },

      async resendCode() {
        const resendAt = get().login.resendAvailableAt;
        if (pendingPhone === null || (resendAt !== null && now() < resendAt)) return;
        await ask(pendingPhone);
      },

      async verifyCode(code) {
        const phoneE164 = pendingPhone;
        if (phoneE164 === null) {
          set({ login: initialLogin });
          return;
        }
        const normalized = normalizeOtpCode(code);
        if (normalized === null) {
          set((s) => ({ login: { ...s.login, error: "invalid_code_format", retryAfterSeconds: null } }));
          return;
        }
        loginController?.abort();
        const ac = new AbortController();
        loginController = ac;
        set((s) => ({ login: { ...s.login, busy: true, error: null, retryAfterSeconds: null } }));
        // A fresh key per sign-in; enrolled by the server only together with this OTP.
        const keyPair = deps.stepUpKeys ? newStepUpKeyPair(deps.stepUpKeys.random) : null;
        try {
          const result = await deps.api.verifyOtp(
            {
              phoneE164,
              code: normalized,
              ...(deps.deviceName !== undefined ? { deviceName: deviceNameOf(deps.deviceName) } : {}),
              ...(keyPair !== null ? { stepUpPublicKey: keyPair.publicKey } : {}),
              ...(deps.client !== undefined ? { client: deps.client } : {}),
            },
            { signal: ac.signal },
          );
          if (loginController !== ac) return;
          generation++;
          pendingPhone = null;
          stored = adopt(result, { userId: result.userId, phoneMasked: maskPhone(phoneE164) });
          await persist(stored);
          await forgetStepUpKey();
          if (keyPair !== null && result.stepUpEnrolled === true) {
            try {
              await deps.stepUpKeys?.storage.save(
                serializeStepUpKey({
                  sessionId: result.sessionId,
                  userId: result.userId,
                  secretKey: keyPair.secretKey,
                }),
              );
            } catch {
              // Without a stored key high-risk commands ask to sign in again; nothing else breaks.
            }
          }
          set({
            status: "signed_in",
            userId: result.userId,
            phoneMasked: stored.phoneMasked,
            expired: false,
            login: initialLogin,
          });
        } catch (err) {
          if (loginController !== ac || ac.signal.aborted) return;
          set((s) => ({ login: { ...s.login, busy: false, ...loginError(err) } }));
        } finally {
          if (loginController === ac) loginController = null;
        }
      },

      editPhone() {
        loginController?.abort();
        loginController = null;
        pendingPhone = null;
        set({ login: initialLogin });
      },

      async signOut() {
        const token = access && access.expiresAt - skew > now() ? access.token : await get().getAccessToken();
        loginController?.abort();
        loginController = null;
        pendingPhone = null;
        // Local first: the user is signed out even when the server cannot be reached.
        await forget();
        signedOut(false);
        if (token !== null) {
          try {
            await deps.api.logout(token);
          } catch {
            // Best effort; the session then ends at its expiry on the server.
          }
        }
      },

      async getAccessToken() {
        if (get().status === "loading") await get().init();
        if (!stored) return null;
        if (access && access.expiresAt - skew > now()) return access.token;
        return refresh();
      },

      invalidateAccessToken(token) {
        if (access?.token === token) access = null;
      },

      async stepUpKey() {
        if (get().status === "loading") await get().init();
        const current = stored;
        if (!current || !deps.stepUpKeys) return null;
        let raw: string | null;
        try {
          raw = await deps.stepUpKeys.storage.load();
        } catch {
          // The phone's own prompt guarding the key was cancelled or failed (the key may still be there).
          throw new StepUpKeyLockedError();
        }
        const key = parseStepUpKey(raw);
        // Only the key of this very session: a leftover of an older session is useless (and dropped).
        if (key === null || key.sessionId !== current.sessionId || key.userId !== current.userId) return null;
        return key;
      },
    };
  });
}

/** The backend accepts 1–80 characters. */
function deviceNameOf(name: string): string {
  const trimmed = name.trim().slice(0, 80);
  return trimmed.length > 0 ? trimmed : "app";
}

export type SessionStore = ReturnType<typeof createSessionStore>;

/** The secure store refused to hand out the step-up key: its biometric prompt was cancelled or failed. */
export class StepUpKeyLockedError extends Error {
  constructor() {
    super("step-up key locked");
    this.name = "StepUpKeyLockedError";
  }
}
