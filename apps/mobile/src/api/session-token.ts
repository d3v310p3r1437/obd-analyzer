// Where backend clients get the signed-in user's access token from. The sign-in flow (src/auth) installs
// its session as the provider; without a session every provider answers null and nothing is sent.

/** Supplies the backend access token (P2-07 OTP login). */
export interface SessionTokenProvider {
  getAccessToken(): Promise<string | null>;
}

export const noSessionTokenProvider: SessionTokenProvider = {
  getAccessToken: () => Promise.resolve(null),
};

/** Same token syntax the backend accepts in `Authorization: Bearer <token>`. */
export const BEARER_TOKEN_RE = /^[A-Za-z0-9._~+/-]+=*$/;
