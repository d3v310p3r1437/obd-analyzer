import { describe, expect, it, vi } from "vitest";
import type { AuthApi } from "../src/api/endpoints";
import { ApiError } from "../src/api/http";
import type { LoginResult, TokenPair } from "../src/api/schemas";
import { maskPhone, normalizeOtpCode, normalizePhone } from "../src/auth/phone";
import { createSessionStore } from "../src/auth/session-store";
import { createMemoryTokenStorage } from "../src/auth/token-storage";
import { AT, AT2, NOW, RT, RT2 } from "./telematics-fixtures";

const PHONE = "+97699112233";

function pair(access = AT, refresh = RT, over: Partial<TokenPair> = {}): TokenPair {
  return {
    sessionId: "s1",
    accessToken: access,
    accessTokenExpiresAt: NOW + 15 * 60_000,
    refreshToken: refresh,
    refreshTokenExpiresAt: NOW + 30 * 86_400_000,
    ...over,
  };
}

function fakeApi(over: Partial<AuthApi> = {}) {
  return {
    requestOtp: vi.fn<AuthApi["requestOtp"]>(
      over.requestOtp ?? (() => Promise.resolve({ retryAfterSeconds: 60, expiresInSeconds: 300 })),
    ),
    verifyOtp: vi.fn<AuthApi["verifyOtp"]>(
      over.verifyOtp ?? (() => Promise.resolve<LoginResult>({ ...pair(), userId: "u1", isNewUser: false })),
    ),
    refresh: vi.fn<AuthApi["refresh"]>(over.refresh ?? (() => Promise.resolve(pair(AT2, RT2)))),
    logout: vi.fn<AuthApi["logout"]>(over.logout ?? (() => Promise.resolve())),
  };
}

function setup(opts: { api?: ReturnType<typeof fakeApi>; stored?: string | null } = {}) {
  let now = NOW;
  const api = opts.api ?? fakeApi();
  const storage = createMemoryTokenStorage(opts.stored ?? null);
  const store = createSessionStore({ api, storage, now: () => now, deviceName: "Android" });
  return {
    api,
    storage,
    store,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function signIn(s: ReturnType<typeof setup>) {
  await s.store.getState().init();
  await s.store.getState().requestCode("9911 2233");
  await s.store.getState().verifyCode("123 456");
}

const storedJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 1,
    sessionId: "s1",
    userId: "u1",
    refreshToken: RT,
    refreshTokenExpiresAt: NOW + 86_400_000,
    phoneMasked: "+976****2233",
    ...over,
  });

describe("phone and code input", () => {
  it("normalizes Mongolian numbers like the backend", () => {
    for (const raw of ["99112233", "9911 2233", "+976 9911-2233", "976 99112233", "0097699112233"]) {
      expect(normalizePhone(raw), raw).toEqual({ ok: true, e164: PHONE });
    }
    expect(normalizePhone("+1 202 555 0100")).toEqual({ ok: true, e164: "+12025550100" });
    for (const bad of ["", "1234", "19112233", "+976 1911 2233", "abc", "9".repeat(40), "+0123456789"]) {
      expect(normalizePhone(bad).ok, bad).toBe(false);
    }
  });

  it("masks numbers and checks the 6-digit code", () => {
    expect(maskPhone(PHONE)).toBe("+976****2233");
    expect(maskPhone("+1234")).toBe("****");
    expect(normalizeOtpCode(" 123 456 ")).toBe("123456");
    expect(normalizeOtpCode("12345")).toBeNull();
    expect(normalizeOtpCode("12345a")).toBeNull();
  });
});

describe("session store", () => {
  it("starts signed out with empty storage", async () => {
    const s = setup();
    expect(s.store.getState().status).toBe("loading");
    await s.store.getState().init();
    expect(s.store.getState()).toMatchObject({ status: "signed_out", expired: false, userId: null });
    await expect(s.store.getState().getAccessToken()).resolves.toBeNull();
  });

  it("signs in with an SMS code and stores only the refresh side, masked", async () => {
    const s = setup();
    await s.store.getState().init();
    await s.store.getState().requestCode("9911 2233");
    expect(s.api.requestOtp).toHaveBeenCalledWith(PHONE, expect.anything());
    expect(s.store.getState().login).toMatchObject({
      step: "code",
      phoneMasked: "+976****2233",
      codeExpiresAt: NOW + 300_000,
      resendAvailableAt: NOW + 60_000,
      busy: false,
      error: null,
    });

    await s.store.getState().verifyCode("123 456");
    expect(s.api.verifyOtp).toHaveBeenCalledWith(
      { phoneE164: PHONE, code: "123456", deviceName: "Android" },
      expect.anything(),
    );
    expect(s.store.getState()).toMatchObject({
      status: "signed_in",
      userId: "u1",
      phoneMasked: "+976****2233",
    });
    expect(s.store.getState().login.step).toBe("phone");

    const saved = JSON.parse(s.storage.peek()!) as Record<string, unknown>;
    expect(saved).toEqual({
      v: 1,
      sessionId: "s1",
      userId: "u1",
      refreshToken: RT,
      refreshTokenExpiresAt: NOW + 30 * 86_400_000,
      phoneMasked: "+976****2233",
    });
    // The access token and the full number are never persisted or exposed in state.
    expect(s.storage.peek()).not.toContain(AT);
    expect(s.storage.peek()).not.toContain("99112233");
    expect(JSON.stringify(s.store.getState())).not.toMatch(/at_|rt_|99112233/);
    await expect(s.store.getState().getAccessToken()).resolves.toBe(AT);
    expect(s.api.refresh).not.toHaveBeenCalled();
  });

  it("validates input before calling the server", async () => {
    const s = setup();
    await s.store.getState().init();
    await s.store.getState().requestCode("12");
    expect(s.store.getState().login.error).toBe("invalid_phone");
    expect(s.api.requestOtp).not.toHaveBeenCalled();

    await s.store.getState().requestCode("99112233");
    await s.store.getState().verifyCode("12");
    expect(s.store.getState().login.error).toBe("invalid_code_format");
    expect(s.api.verifyOtp).not.toHaveBeenCalled();
  });

  it("maps server errors of the login flow", async () => {
    const cases: [ApiError, string, number | null][] = [
      [
        new ApiError("bad_request", { status: 400, serverCode: "phone_not_supported" }),
        "phone_not_supported",
        null,
      ],
      [new ApiError("rate_limited", { status: 429, retryAfterSeconds: 30 }), "rate_limited", 30],
      [new ApiError("unavailable", { status: 503, serverCode: "sms_unavailable" }), "sms_unavailable", null],
      [new ApiError("timeout"), "network", null],
      [new ApiError("not_configured"), "not_configured", null],
      [new ApiError("server", { status: 500 }), "failed", null],
    ];
    for (const [err, expected, retry] of cases) {
      const s = setup({ api: fakeApi({ requestOtp: () => Promise.reject(err) }) });
      await s.store.getState().init();
      await s.store.getState().requestCode("99112233");
      expect(s.store.getState().login).toMatchObject({
        step: "phone",
        busy: false,
        error: expected,
        retryAfterSeconds: retry,
      });
    }

    const wrong = setup({
      api: fakeApi({
        verifyOtp: () =>
          Promise.reject(new ApiError("unauthorized", { status: 401, serverCode: "invalid_code" })),
      }),
    });
    await signIn(wrong);
    expect(wrong.store.getState()).toMatchObject({
      status: "signed_out",
      login: { step: "code", error: "wrong_code" },
    });
    expect(wrong.storage.peek()).toBeNull();
  });

  it("lets a new code be requested only after the cooldown", async () => {
    const s = setup();
    await s.store.getState().init();
    await s.store.getState().requestCode("99112233");
    await s.store.getState().resendCode();
    expect(s.api.requestOtp).toHaveBeenCalledTimes(1);
    s.advance(60_000);
    await s.store.getState().resendCode();
    expect(s.api.requestOtp).toHaveBeenCalledTimes(2);
    expect(s.api.requestOtp.mock.calls[1]![0]).toBe(PHONE);
  });

  it("forgets the number when the user goes back to the phone step", async () => {
    const s = setup();
    await s.store.getState().init();
    await s.store.getState().requestCode("99112233");
    s.store.getState().editPhone();
    expect(s.store.getState().login.step).toBe("phone");
    await s.store.getState().verifyCode("123456");
    expect(s.api.verifyOtp).not.toHaveBeenCalled();
    await s.store.getState().resendCode();
    expect(s.api.requestOtp).toHaveBeenCalledTimes(1);
  });

  it("restores a saved session and refreshes the access token on first use", async () => {
    const s = setup({ stored: storedJson() });
    await s.store.getState().init();
    expect(s.store.getState()).toMatchObject({
      status: "signed_in",
      userId: "u1",
      phoneMasked: "+976****2233",
    });
    await expect(s.store.getState().getAccessToken()).resolves.toBe(AT2);
    expect(s.api.refresh).toHaveBeenCalledWith(RT);
    // The rotated refresh token replaces the used one.
    expect(JSON.parse(s.storage.peek()!)).toMatchObject({ refreshToken: RT2 });
    await expect(s.store.getState().getAccessToken()).resolves.toBe(AT2);
    expect(s.api.refresh).toHaveBeenCalledTimes(1);
  });

  it("drops a corrupt or expired saved session", async () => {
    for (const stored of ["not json", JSON.stringify({ v: 1 }), storedJson({ refreshToken: "x" })]) {
      const s = setup({ stored });
      await s.store.getState().init();
      expect(s.store.getState()).toMatchObject({ status: "signed_out", expired: false });
      expect(s.storage.peek()).toBeNull();
    }
    const old = setup({ stored: storedJson({ refreshTokenExpiresAt: NOW - 1 }) });
    await old.store.getState().init();
    expect(old.store.getState()).toMatchObject({ status: "signed_out", expired: true });
    expect(old.storage.peek()).toBeNull();
  });

  it("refreshes only once for concurrent callers (a reused refresh token would end the session)", async () => {
    let release!: (p: TokenPair) => void;
    const api = fakeApi({ refresh: () => new Promise((resolve) => (release = resolve)) });
    const s = setup({ api, stored: storedJson() });
    await s.store.getState().init();
    const a = s.store.getState().getAccessToken();
    const b = s.store.getState().getAccessToken();
    const c = s.store.getState().getAccessToken();
    await Promise.resolve();
    release(pair(AT2, RT2));
    await expect(Promise.all([a, b, c])).resolves.toEqual([AT2, AT2, AT2]);
    expect(api.refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes shortly before the access token expires", async () => {
    const s = setup();
    await signIn(s);
    s.advance(15 * 60_000 - 10_000); // inside the 30 s skew
    await expect(s.store.getState().getAccessToken()).resolves.toBe(AT2);
    expect(s.api.refresh).toHaveBeenCalledWith(RT);
  });

  it("signs out when the server refuses the refresh token", async () => {
    const api = fakeApi({
      refresh: () =>
        Promise.reject(new ApiError("unauthorized", { status: 401, serverCode: "refresh_token_reused" })),
    });
    const s = setup({ api, stored: storedJson() });
    await s.store.getState().init();
    await expect(s.store.getState().getAccessToken()).resolves.toBeNull();
    expect(s.store.getState()).toMatchObject({
      status: "signed_out",
      expired: true,
      userId: null,
      phoneMasked: null,
    });
    expect(s.storage.peek()).toBeNull();
  });

  it("keeps the session when the server cannot be reached", async () => {
    const api = fakeApi({ refresh: () => Promise.reject(new ApiError("network")) });
    const s = setup({ api, stored: storedJson() });
    await s.store.getState().init();
    await expect(s.store.getState().getAccessToken()).resolves.toBeNull();
    expect(s.store.getState().status).toBe("signed_in");
    expect(s.storage.peek()).not.toBeNull();
    api.refresh.mockImplementation(() => Promise.resolve(pair(AT2, RT2)));
    await expect(s.store.getState().getAccessToken()).resolves.toBe(AT2);
  });

  it("forgets a token the server refused, so the next call refreshes", async () => {
    const s = setup();
    await signIn(s);
    s.store.getState().invalidateAccessToken("at_other");
    await expect(s.store.getState().getAccessToken()).resolves.toBe(AT);
    s.store.getState().invalidateAccessToken(AT);
    await expect(s.store.getState().getAccessToken()).resolves.toBe(AT2);
  });

  it("signs out locally first and revokes the session on the server", async () => {
    const s = setup();
    await signIn(s);
    await s.store.getState().signOut();
    expect(s.store.getState()).toMatchObject({ status: "signed_out", expired: false, userId: null });
    expect(s.storage.peek()).toBeNull();
    expect(s.api.logout).toHaveBeenCalledWith(AT);
    await expect(s.store.getState().getAccessToken()).resolves.toBeNull();
  });

  it("signs out even when the server is unreachable", async () => {
    const api = fakeApi({ logout: () => Promise.reject(new ApiError("network")) });
    const s = setup({ api });
    await signIn(s);
    await s.store.getState().signOut();
    expect(s.store.getState().status).toBe("signed_out");
    expect(s.storage.peek()).toBeNull();
  });

  it("a sign-out during a refresh still revokes the refreshed session", async () => {
    let release!: (p: TokenPair) => void;
    const api = fakeApi({ refresh: () => new Promise((resolve) => (release = resolve)) });
    const s = setup({ api, stored: storedJson() });
    await s.store.getState().init();
    const pending = s.store.getState().getAccessToken();
    await Promise.resolve();
    const out = s.store.getState().signOut();
    release(pair(AT2, RT2));
    await expect(pending).resolves.toBe(AT2);
    await out;
    expect(api.refresh).toHaveBeenCalledTimes(1);
    expect(api.logout).toHaveBeenCalledWith(AT2);
    expect(s.store.getState().status).toBe("signed_out");
    expect(s.storage.peek()).toBeNull();
    await expect(s.store.getState().getAccessToken()).resolves.toBeNull();
  });
});
