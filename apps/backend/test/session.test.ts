import { stepUpAccountPurpose } from "@obda/protocol";
import { describe, expect, it } from "vitest";
import { MemoryStepUpStore } from "../src/adapters/memory-step-up.js";
import { ENDED_RECORD_RETENTION_MS, createBackground } from "../src/jobs/background.js";
import { PHONE_A, PHONE_B, createTestApp, errorCode, login, stepUpProof } from "./helpers.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("sessions and tokens", () => {
  it("issues opaque tokens that are stored only as hashes", async () => {
    const app = createTestApp();
    const { userId, tokens } = await login(app, PHONE_A, "Pixel 8");
    expect(tokens.accessToken).toMatch(/^at_[A-Za-z0-9_-]{43}$/);
    expect(tokens.refreshToken).toMatch(/^rt_[A-Za-z0-9_-]{43}$/);
    const auth = await app.services.sessions.authenticate(tokens.accessToken);
    expect(auth).toEqual({ userId, sessionId: tokens.sessionId, clientKind: "app" });

    const stored = JSON.stringify(app.repos.sessions.dumpTokens());
    expect(stored).not.toContain(tokens.accessToken);
    expect(stored).not.toContain(tokens.refreshToken);
    expect(stored).not.toContain(tokens.accessToken.slice(3));
  });

  it("rejects unknown, malformed and expired access tokens", async () => {
    const app = createTestApp();
    const { tokens } = await login(app, PHONE_A);
    expect(await errorCode(app.services.sessions.authenticate("at_" + "A".repeat(43)))).toBe(
      "401 invalid_token",
    );
    expect(await errorCode(app.services.sessions.authenticate("nonsense"))).toBe("401 invalid_token");
    // A refresh token is not an access token.
    expect(await errorCode(app.services.sessions.authenticate(tokens.refreshToken))).toBe(
      "401 invalid_token",
    );
    app.clock.advance(15 * MINUTE);
    expect(await errorCode(app.services.sessions.authenticate(tokens.accessToken))).toBe("401 invalid_token");
  });

  it("rotates refresh tokens and retires the old access token", async () => {
    const app = createTestApp();
    const { userId, tokens } = await login(app, PHONE_A);
    app.clock.advance(MINUTE);
    const next = await app.services.sessions.refresh(tokens.refreshToken);
    expect(next.sessionId).toBe(tokens.sessionId);
    expect(next.refreshToken).not.toBe(tokens.refreshToken);
    expect(next.accessToken).not.toBe(tokens.accessToken);
    expect(await errorCode(app.services.sessions.authenticate(tokens.accessToken))).toBe("401 invalid_token");
    expect((await app.services.sessions.authenticate(next.accessToken)).userId).toBe(userId);
  });

  it("detects refresh token reuse and revokes the whole family", async () => {
    const app = createTestApp();
    const { userId, tokens } = await login(app, PHONE_A);
    const next = await app.services.sessions.refresh(tokens.refreshToken);
    // An attacker (or the victim) replays the old refresh token.
    expect(await errorCode(app.services.sessions.refresh(tokens.refreshToken))).toBe(
      "401 refresh_token_reused",
    );
    // Every token of the family is now dead.
    expect(await errorCode(app.services.sessions.authenticate(next.accessToken))).toBe("401 invalid_token");
    expect(await errorCode(app.services.sessions.refresh(next.refreshToken))).toBe("401 invalid_token");
    const [session] = await app.services.sessions.list(userId);
    expect(session).toBeDefined();
    expect(session?.revokedAt).not.toBeNull();
  });

  it("a concurrent double refresh lets only one win", async () => {
    const app = createTestApp();
    const { tokens } = await login(app, PHONE_A);
    const results = await Promise.allSettled([
      app.services.sessions.refresh(tokens.refreshToken),
      app.services.sessions.refresh(tokens.refreshToken),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("refresh tokens expire, and sessions cannot outlive their maximum age", async () => {
    const app = createTestApp();
    const { tokens } = await login(app, PHONE_A);
    app.clock.advance(30 * DAY);
    expect(await errorCode(app.services.sessions.refresh(tokens.refreshToken))).toBe("401 invalid_token");

    const second = await login(app, PHONE_A);
    const loginAt = app.clock.now();
    let refresh = second.tokens.refreshToken;
    for (let i = 0; i < 4; i++) {
      app.clock.advance(20 * DAY);
      const pair = await app.services.sessions.refresh(refresh);
      expect(pair.refreshTokenExpiresAt).toBeLessThanOrEqual(loginAt + 90 * DAY);
      refresh = pair.refreshToken;
    }
    app.clock.advance(20 * DAY); // 100 days after login
    expect(await errorCode(app.services.sessions.refresh(refresh))).toBe("401 invalid_token");
  });

  it("logout ends one session; logout-all ends every session of the user only", async () => {
    const app = createTestApp();
    const a1 = await login(app, PHONE_A, "phone");
    app.clock.advance(MINUTE);
    const a2 = await login(app, PHONE_A, "tablet");
    const b = await login(app, PHONE_B);

    await app.services.sessions.logout(a1.tokens.sessionId);
    expect(await errorCode(app.services.sessions.authenticate(a1.tokens.accessToken))).toBe(
      "401 invalid_token",
    );
    expect(await errorCode(app.services.sessions.refresh(a1.tokens.refreshToken))).toBe("401 invalid_token");
    await app.services.sessions.authenticate(a2.tokens.accessToken);

    await app.services.sessions.logoutAll(a1.userId);
    expect(await errorCode(app.services.sessions.authenticate(a2.tokens.accessToken))).toBe(
      "401 invalid_token",
    );
    await app.services.sessions.authenticate(b.tokens.accessToken);

    const listed = await app.services.sessions.list(a1.userId);
    expect(listed).toHaveLength(2);
    expect(listed.every((s) => s.revokedAt !== null)).toBe(true);
    expect(await app.services.sessions.list(b.userId)).toHaveLength(1);
  });

  it("the retention job deletes sessions revoked or ended over 30 days ago, with tokens and step-up keys", async () => {
    const stepUpStore = new MemoryStepUpStore();
    const app = createTestApp({ SESSION_MAX_AGE_SECONDS: String(40 * 24 * 3600) }, { stepUpStore });
    const revoked = await login(app, PHONE_A, "old phone");
    const ra = await app.services.sessions.authenticate(revoked.tokens.accessToken);
    await stepUpProof(app, ra, stepUpAccountPurpose("export")); // enrolls a key for it
    await app.services.sessions.logout(revoked.tokens.sessionId);
    app.clock.advance(MINUTE);
    const live = await login(app, PHONE_A, "phone");
    const la = await app.services.sessions.authenticate(live.tokens.accessToken);
    await stepUpProof(app, la, stepUpAccountPurpose("export"));
    expect(stepUpStore.keyCount()).toBe(2);

    app.clock.advance(29 * DAY);
    const bg = createBackground(app.services);
    const purge = bg.jobs.find((j) => j.name === "retention-purge");
    await purge?.run();
    expect(await app.services.sessions.list(revoked.userId)).toHaveLength(2);

    app.clock.advance(2 * DAY); // revoked 31 days ago; the live one ends at 40 days
    await purge?.run();
    expect((await app.services.sessions.list(revoked.userId)).map((x) => x.id)).toEqual([
      live.tokens.sessionId,
    ]);
    expect(app.repos.sessions.dumpTokens().some((t) => t.sessionId === revoked.tokens.sessionId)).toBe(false);
    expect(stepUpStore.keyCount()).toBe(1);
    expect(app.logger.entries.some((e) => e.message === "session retention")).toBe(true);

    // Ended by age: kept 30 days past its end too.
    app.clock.advance(9 * DAY + ENDED_RECORD_RETENTION_MS + MINUTE);
    await purge?.run();
    expect(await app.services.sessions.list(live.userId)).toEqual([]);
    expect(stepUpStore.keyCount()).toBe(0);
  });
});
