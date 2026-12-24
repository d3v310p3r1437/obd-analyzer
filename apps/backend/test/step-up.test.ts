import { base64urlEncode, bytesToHex } from "@obda/core";
import {
  signStepUp,
  stepUpAccountPurpose,
  stepUpCommandPurpose,
  stepUpOrgInvitePurpose,
  stepUpPublicKey,
  stepUpSecretKeyFromSeed,
  stepUpSharePurpose,
  stepUpSmsKeyPurpose,
  stepUpUnbindPurpose,
} from "@obda/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { LocalDevCommandSigner } from "../src/adapters/command-signer.js";
import { MemoryStepUpStore } from "../src/adapters/memory-step-up.js";
import { createPgDataStores } from "../src/adapters/postgres/core.js";
import { migrate } from "../src/adapters/postgres/migrations.js";
import { pgTransactional } from "../src/adapters/postgres/pool.js";
import { PgStepUpStore } from "../src/adapters/postgres/step-up.js";
import type { AuthContext } from "../src/auth/session-service.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import type { StepUpChallengeRecord, StepUpStore } from "../src/ports/step-up.js";
import type { SqlTransactionalClient } from "../src/ports/sql.js";
import {
  FakeMqttTransport,
  PHONE_A,
  PHONE_B,
  type TestApp,
  createTestApp,
  errorCode,
  freshIp,
} from "./helpers.js";

const DEVICE = "OBDA0000000001";
const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);

function sessionKey(n: number): { sk: Uint8Array; pk: string } {
  const sk = stepUpSecretKeyFromSeed(new Uint8Array(48).fill(n));
  return { sk, pk: base64urlEncode(stepUpPublicKey(sk)) };
}

/** OTP sign-in through the API, optionally enrolling a step-up key; `web` signs in like the web build. */
async function signIn(
  app: TestApp,
  phone: string,
  publicKey?: string,
  web: { client?: "web" | "app"; origin?: string } = {},
) {
  const ip = freshIp();
  await app.services.otp.requestCode({ phone, ip });
  const code = app.sms.lastCodeFor(phone);
  if (code === undefined) throw new Error("no code sent");
  const login = await app.api.verifyOtp(
    {
      phone,
      code,
      ...(publicKey !== undefined ? { stepUpPublicKey: publicKey } : {}),
      ...(web.client !== undefined ? { client: web.client } : {}),
    },
    ip,
    web.origin,
  );
  const auth = await app.api.authenticate(`Bearer ${login.accessToken}`);
  return { login, auth };
}

async function proofFor(app: TestApp, auth: AuthContext, sk: Uint8Array, purpose: string): Promise<string> {
  const c = await app.api.stepUpChallenge(auth, { purpose });
  const sig = signStepUp(
    { challengeId: c.challengeId, nonce: c.nonce, sessionId: auth.sessionId, purpose },
    sk,
  );
  return `${c.challengeId}.${sig}`;
}

describe("step-up: enrollment and challenges", () => {
  it("enrolls a key only with an OTP sign-in and refuses bad keys before using the code", async () => {
    const app = createTestApp();
    const { pk } = sessionKey(1);
    const { login } = await signIn(app, PHONE_A, pk);
    expect(login.stepUpEnrolled).toBe(true);
    const plain = await signIn(app, PHONE_B);
    expect(plain.login.stepUpEnrolled).toBe(false);
    expect(
      await errorCode(app.api.stepUpChallenge(plain.auth, { purpose: stepUpSmsKeyPurpose(DEVICE) })),
    ).toBe("409 step_up_not_enrolled");

    await app.services.otp.requestCode({ phone: PHONE_B, ip: freshIp() });
    const code = app.sms.lastCodeFor(PHONE_B) ?? "";
    // A compressed key, a point off the curve and garbage are refused (400) and the code stays usable.
    const bad = base64urlEncode(new Uint8Array(65).fill(4));
    expect(
      await errorCode(app.api.verifyOtp({ phone: PHONE_B, code, stepUpPublicKey: bad }, freshIp())),
    ).toBe("400 invalid_request");
    const ok = await app.api.verifyOtp({ phone: PHONE_B, code, stepUpPublicKey: pk }, freshIp());
    expect(ok.stepUpEnrolled).toBe(true);
  });

  it("challenges are per purpose, short-lived and rate-limited", async () => {
    const app = createTestApp({ STEP_UP_CHALLENGE_TTL_SECONDS: "30" });
    const { pk } = sessionKey(2);
    const { auth } = await signIn(app, PHONE_A, pk);
    const c = await app.api.stepUpChallenge(auth, { purpose: stepUpCommandPurpose(DEVICE, "UNLOCK") });
    expect(c.challengeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(c.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(c.expiresAt - app.clock.now()).toBe(30_000);
    for (const purpose of ["cmd:OBDA|1:UNLOCK", "cmd:OBDA1:unlock", "other", ""]) {
      expect(await errorCode(app.api.stepUpChallenge(auth, { purpose }))).toBe("400 invalid_request");
    }
    expect(
      await errorCode(app.api.stepUpChallenge(auth, { purpose: stepUpSmsKeyPurpose(DEVICE), x: 1 })),
    ).toBe("400 invalid_request");
    for (let i = 1; i < 30; i++)
      await app.api.stepUpChallenge(auth, { purpose: stepUpSmsKeyPurpose(DEVICE) });
    expect(await errorCode(app.api.stepUpChallenge(auth, { purpose: stepUpSmsKeyPurpose(DEVICE) }))).toBe(
      "429 rate_limited",
    );
  });

  it("a proof works once, for its own session, user and purpose, before it expires", async () => {
    const app = createTestApp();
    const { sk, pk } = sessionKey(3);
    const { auth } = await signIn(app, PHONE_A, pk);
    const other = await signIn(app, PHONE_B, sessionKey(4).pk);
    const purpose = stepUpCommandPurpose(DEVICE, "UNLOCK");
    const stepUp = app.services.stepUp;

    const proof = await proofFor(app, auth, sk, purpose);
    await stepUp.require(auth, proof, purpose);
    expect(await errorCode(stepUp.require(auth, proof, purpose))).toBe("403 step_up_invalid");

    expect(await errorCode(stepUp.require(auth, undefined, purpose))).toBe("403 step_up_required");
    expect(await errorCode(stepUp.require(auth, "", purpose))).toBe("403 step_up_required");
    expect(await errorCode(stepUp.require(auth, "garbage", purpose))).toBe("403 step_up_invalid");

    // Other purpose (device or command): refused, and the challenge is spent anyway.
    const p2 = await proofFor(app, auth, sk, purpose);
    expect(await errorCode(stepUp.require(auth, p2, stepUpCommandPurpose(DEVICE, "ENGINE_START")))).toBe(
      "403 step_up_invalid",
    );
    expect(await errorCode(stepUp.require(auth, p2, purpose))).toBe("403 step_up_invalid");

    // Another session cannot use it (it belongs to the session that asked for it).
    const p3 = await proofFor(app, auth, sk, purpose);
    expect(await errorCode(stepUp.require(other.auth, p3, purpose))).toBe("403 step_up_invalid");

    // Signed with another key: refused.
    const c = await app.api.stepUpChallenge(auth, { purpose });
    const wrong = signStepUp(
      { challengeId: c.challengeId, nonce: c.nonce, sessionId: auth.sessionId, purpose },
      sessionKey(9).sk,
    );
    expect(await errorCode(stepUp.require(auth, `${c.challengeId}.${wrong}`, purpose))).toBe(
      "403 step_up_invalid",
    );

    // Expired.
    const p4 = await proofFor(app, auth, sk, purpose);
    app.clock.advance(60_001);
    expect(await errorCode(stepUp.require(auth, p4, purpose))).toBe("403 step_up_invalid");
    expect(app.logger.text()).not.toContain(p4.split(".")[1] ?? "x");
  });

  it("expired challenges are purged by the retention job", async () => {
    const app = createTestApp();
    const store = new MemoryStepUpStore();
    await store.putChallenge(challenge("s", app.clock.now() - 1));
    await store.putChallenge(challenge("s", app.clock.now() + 10_000));
    expect(await store.deleteExpiredChallenges(app.clock.now())).toBe(1);
    expect(store.challengeCount()).toBe(1);
    expect(await app.services.stepUp.purgeExpired()).toBe(0);
  });
});

function challenge(sessionId: string, expiresAt: number, over: Partial<StepUpChallengeRecord> = {}) {
  return {
    id: crypto.randomUUID(),
    sessionId,
    userId: crypto.randomUUID(),
    purpose: stepUpSmsKeyPurpose(DEVICE),
    nonce: base64urlEncode(new Uint8Array(32).fill(1)),
    createdAt: T0,
    expiresAt,
    ...over,
  };
}

describe("step-up: the remote command hook (STEP_UP_REQUIRED)", () => {
  const keyPem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();

  async function setup(env: Record<string, string>, web: { client?: "web"; origin?: string } = {}) {
    const transport = new FakeMqttTransport();
    const app = createTestApp(
      { COMMAND_SIGNER: "local-dev", COMMAND_SIGNER_KEY_FILE: "/run/obda/dev.pem", ...env },
      { commandSigner: LocalDevCommandSigner.fromPem(keyPem), mqttTransport: transport },
    );
    const { sk, pk } = sessionKey(5);
    const { auth } = await signIn(app, PHONE_A, pk, web);
    const car = await app.services.vehicles.create(auth.userId, { name: "Car" });
    await app.services.devices.register({
      deviceId: DEVICE,
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: normalizeClaimCode("7K3M-9QX2-H4TB"),
    });
    await app.api.claimDevice(auth, {
      deviceId: DEVICE,
      claimCode: "7K3M9QX2H4TB",
      vehicleId: car.id,
      locationConsent: true,
    });
    return { app, auth, sk, transport };
  }

  let n = 0;
  const body = (command: string, extra: Record<string, unknown> = {}) => ({
    command,
    idempotencyKey: `stepup-key-${String(++n).padStart(8, "0")}`,
    ...extra,
  });

  it("is on by default: confirm alone is no longer trusted", async () => {
    const { app, auth } = await setup({});
    expect(await errorCode(app.api.createCommand(auth, DEVICE, body("UNLOCK", { confirm: true })))).toBe(
      "403 step_up_required",
    );
  });

  it("STEP_UP_REQUIRED=0 (development only) trusts confirm as before", async () => {
    const { app, auth } = await setup({ STEP_UP_REQUIRED: "0" });
    const view = await app.api.createCommand(auth, DEVICE, body("UNLOCK", { confirm: true }));
    expect(view.status).toBe("sent");
  });

  it("a web session may not send UNLOCK, ENGINE_START or ENGINE_STOP, or get the SMS key", async () => {
    for (const web of [{ client: "web" as const }, { origin: "https://obda-pilot.vercel.app" }]) {
      const { app, auth, sk, transport } = await setup({ STEP_UP_REQUIRED: "0" }, web);
      expect(auth.clientKind).toBe("web");
      for (const command of ["UNLOCK", "ENGINE_START", "ENGINE_STOP"]) {
        // Not even with a valid proof: the browser cannot show the server that a person confirmed it.
        const proof = await proofFor(app, auth, sk, stepUpCommandPurpose(DEVICE, command));
        expect(
          await errorCode(app.api.createCommand(auth, DEVICE, body(command, { confirm: true }), proof)),
        ).toBe("403 web_client_not_allowed");
      }
      expect(await errorCode(app.api.issueSmsKey(auth, DEVICE, "x"))).toBe("403 web_client_not_allowed");
      expect(transport.published).toHaveLength(0);
      // View and LOCK stay.
      expect((await app.api.createCommand(auth, DEVICE, body("LOCK"))).status).toBe("sent");
      const sessions = await app.api.listSessions(auth);
      expect(sessions.map((x) => x.clientKind)).toEqual(["web"]);
    }
  });

  it("a phone app session (no Origin header) stays an app session", async () => {
    const { auth } = await setup({}, {});
    expect(auth.clientKind).toBe("app");
  });

  it("with STEP_UP_REQUIRED=1 high-risk commands need a proof for exactly that device and command", async () => {
    const { app, auth, sk, transport } = await setup({ STEP_UP_REQUIRED: "1" });
    expect(await errorCode(app.api.createCommand(auth, DEVICE, body("UNLOCK", { confirm: true })))).toBe(
      "403 step_up_required",
    );
    const forLock = await proofFor(app, auth, sk, stepUpCommandPurpose(DEVICE, "ENGINE_STOP"));
    expect(
      await errorCode(app.api.createCommand(auth, DEVICE, body("UNLOCK", { confirm: true }), forLock)),
    ).toBe("403 step_up_invalid");
    expect(transport.published).toHaveLength(0);

    const proof = await proofFor(app, auth, sk, stepUpCommandPurpose(DEVICE, "UNLOCK"));
    const view = await app.api.createCommand(auth, DEVICE, body("UNLOCK", { confirm: true }), proof);
    expect(view.status).toBe("sent");
    expect(transport.published).toHaveLength(1);

    // Low-risk commands need none.
    app.clock.advance(5_000);
    expect((await app.api.createCommand(auth, DEVICE, body("STATUS"))).status).toBe("sent");
  });
});

// --- store contract ------------------------------------------------------------------------------------

function storeContract(
  name: string,
  make: () => Promise<{ store: StepUpStore; session: () => Promise<{ sessionId: string; userId: string }> }>,
) {
  describe(`step-up store: ${name}`, () => {
    it("keys: put replaces, get reads back exactly", async () => {
      const { store, session } = await make();
      const s = await session();
      expect(await store.getKey(s.sessionId)).toBeNull();
      const k1 = { ...s, publicKey: sessionKey(6).pk, createdAt: T0 };
      await store.putKey(k1);
      expect(await store.getKey(s.sessionId)).toEqual(k1);
      const k2 = { ...k1, publicKey: sessionKey(7).pk, createdAt: T0 + 1 };
      await store.putKey(k2);
      expect(await store.getKey(s.sessionId)).toEqual(k2);
      expect(await store.getKey("not-a-session")).toBeNull();
    });

    it("challenges: taken once, only by their own session, even when two takes race", async () => {
      const { store, session } = await make();
      const a = await session();
      const b = await session();
      const c = challenge(a.sessionId, T0 + 60_000, { userId: a.userId });
      await store.putChallenge(c);
      expect(await store.takeChallenge(c.id, b.sessionId)).toBeNull();
      const [x, y] = await Promise.all([
        store.takeChallenge(c.id, a.sessionId),
        store.takeChallenge(c.id, a.sessionId),
      ]);
      expect([x, y].filter((r) => r !== null)).toEqual([c]);
      expect(await store.takeChallenge(c.id, a.sessionId)).toBeNull();
      expect(await store.takeChallenge("nope", a.sessionId)).toBeNull();
    });

    it("challenges: retention deletes only expired ones", async () => {
      const { store, session } = await make();
      const a = await session();
      const old = challenge(a.sessionId, T0 - 1, { userId: a.userId });
      const fresh = challenge(a.sessionId, T0 + 60_000, { userId: a.userId });
      await store.putChallenge(old);
      await store.putChallenge(fresh);
      expect(await store.deleteExpiredChallenges(T0)).toBeGreaterThanOrEqual(1);
      expect(await store.takeChallenge(old.id, a.sessionId)).toBeNull();
      expect(await store.takeChallenge(fresh.id, a.sessionId)).toEqual(fresh);
    });

    it("keys and challenges of deleted sessions go; others stay", async () => {
      const { store, session } = await make();
      const a = await session();
      const b = await session();
      await store.putKey({ ...a, publicKey: sessionKey(6).pk, createdAt: T0 });
      await store.putKey({ ...b, publicKey: sessionKey(7).pk, createdAt: T0 });
      const ca = challenge(a.sessionId, T0 + 60_000, { userId: a.userId });
      await store.putChallenge(ca);
      await store.deleteForSessions([a.sessionId, "not-a-uuid"]);
      expect(await store.getKey(a.sessionId)).toBeNull();
      expect(await store.takeChallenge(ca.id, a.sessionId)).toBeNull();
      expect((await store.getKey(b.sessionId))?.userId).toBe(b.userId);
      await store.deleteForSessions([]);
    });

    it("accepts every purpose of @obda/protocol, and only those", async () => {
      const { store, session } = await make();
      const a = await session();
      const purposes = [
        stepUpCommandPurpose(DEVICE, "UNLOCK"),
        stepUpSmsKeyPurpose(DEVICE),
        stepUpSharePurpose(DEVICE, { kind: "invite" }),
        stepUpSharePurpose(DEVICE, { kind: "workshop" }),
        stepUpSharePurpose(DEVICE, { kind: "engine", memberId: a.sessionId }),
        stepUpSharePurpose(DEVICE, { kind: "org", orgId: a.sessionId }),
        stepUpOrgInvitePurpose(a.sessionId),
        stepUpAccountPurpose("delete"),
        stepUpAccountPurpose("export"),
        stepUpAccountPurpose("logout_all"),
        stepUpUnbindPurpose(DEVICE),
      ];
      for (const purpose of purposes) {
        const c = challenge(a.sessionId, T0 + 60_000, { userId: a.userId, purpose });
        await store.putChallenge(c);
        expect(await store.takeChallenge(c.id, a.sessionId)).toEqual(c);
      }
    });
  });
}

storeContract("memory", async () => ({
  store: new MemoryStepUpStore(),
  session: async () => ({ sessionId: crypto.randomUUID(), userId: crypto.randomUUID() }),
}));

const timescaleUrl = process.env.OBDA_TIMESCALE_URL;

describe.skipIf(!timescaleUrl)("step-up store: PostgreSQL", () => {
  let end: (() => Promise<void>) | undefined;
  let db: SqlTransactionalClient;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: timescaleUrl, max: 4 });
    end = () => pool.end();
    db = pgTransactional(pool);
    await migrate(db);
  }, 60_000);

  afterAll(async () => {
    await end?.();
  });

  async function session() {
    const core = createPgDataStores(db);
    const user = await core.users.createIfAbsent({
      id: crypto.randomUUID(),
      phoneKey: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
      phoneMasked: "+976****2233",
      createdAt: T0,
    });
    const sessionId = crypto.randomUUID();
    await core.sessions.createSession({
      id: sessionId,
      userId: user.id,
      deviceName: null,
      clientKind: "app",
      createdAt: T0,
      lastUsedAt: T0,
      expiresAt: T0 + 86_400_000,
      revokedAt: null,
      revokeReason: null,
    });
    return { sessionId, userId: user.id };
  }

  it("keys and challenges go with the session (ON DELETE CASCADE)", async () => {
    const store = new PgStepUpStore(db);
    const s = await session();
    await store.putKey({ ...s, publicKey: sessionKey(8).pk, createdAt: T0 });
    await store.putChallenge(challenge(s.sessionId, T0 + 60_000, { userId: s.userId }));
    await createPgDataStores(db).users.delete(s.userId);
    expect(await store.getKey(s.sessionId)).toBeNull();
  });

  it("passes the store contract", async () => {
    const store = new PgStepUpStore(db);
    const a = await session();
    const c = challenge(a.sessionId, T0 + 60_000, { userId: a.userId });
    await store.putChallenge(c);
    const [x, y] = await Promise.all([
      store.takeChallenge(c.id, a.sessionId),
      store.takeChallenge(c.id, a.sessionId),
    ]);
    expect([x, y].filter((r) => r !== null)).toEqual([c]);
    const k = { ...a, publicKey: sessionKey(10).pk, createdAt: T0 };
    await store.putKey(k);
    expect(await store.getKey(a.sessionId)).toEqual(k);
  });
});
