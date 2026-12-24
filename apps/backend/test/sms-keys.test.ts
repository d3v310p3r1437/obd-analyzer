import { base64urlDecode, base64urlEncode, bytesToHex, hexToBytes } from "@obda/core";
import {
  deriveUserKey,
  signStepUp,
  stepUpPublicKey,
  stepUpSecretKeyFromSeed,
  stepUpSmsKeyPurpose,
  stepUpUnbindPurpose,
} from "@obda/protocol";
import { describe, expect, it } from "vitest";
import {
  LocalDevSmsKeyDeriver,
  NoSmsKeyDeriver,
  createSmsKeyDeriver,
} from "../src/adapters/sms-key-vault.js";
import { createServices } from "../src/app.js";
import type { AuthContext } from "../src/auth/session-service.js";
import { userKid } from "../src/commands/schema.js";
import { normalizeClaimCode } from "../src/devices/claim-code.js";
import { OutboxSmsSender } from "../src/adapters/sms.js";
import { PHONE_A, PHONE_B, type TestApp, createTestApp, errorCode, freshIp, testConfig } from "./helpers.js";

const DEVICE = "OBDA0000000001";
const OTHER = "OBDA0000000002";
/** command-protocol §5 test K_dev. */
const K_DEV_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const LOCAL_DEV = { SMS_KEY_VAULT: "local-dev", SMS_KEY_DEV_FILE: "/run/obda/dev-device-keys.json" };

const sk = stepUpSecretKeyFromSeed(new Uint8Array(48).fill(42));
const pk = base64urlEncode(stepUpPublicKey(sk));

async function signIn(app: TestApp, phone: string) {
  const ip = freshIp();
  await app.services.otp.requestCode({ phone, ip });
  const code = app.sms.lastCodeFor(phone) ?? "";
  const login = await app.api.verifyOtp({ phone, code, stepUpPublicKey: pk }, ip);
  return app.api.authenticate(`Bearer ${login.accessToken}`);
}

async function proof(app: TestApp, auth: AuthContext, purpose: string): Promise<string> {
  const c = await app.api.stepUpChallenge(auth, { purpose });
  const fields = { challengeId: c.challengeId, nonce: c.nonce, sessionId: auth.sessionId, purpose };
  return `${c.challengeId}.${signStepUp(fields, sk)}`;
}

async function setup(env: Record<string, string> = LOCAL_DEV) {
  const deriver =
    env.SMS_KEY_VAULT === "local-dev"
      ? LocalDevSmsKeyDeriver.fromJson(JSON.stringify({ [DEVICE]: K_DEV_HEX, [OTHER]: K_DEV_HEX }))
      : new NoSmsKeyDeriver();
  const app = createTestApp(env, { smsKeyDeriver: deriver });
  const auth = await signIn(app, PHONE_A);
  const authB = await signIn(app, PHONE_B);
  const car = await app.services.vehicles.create(auth.userId, { name: "Car" });
  for (const [id, code] of [
    [DEVICE, "7K3M-9QX2-H4TB"],
    [OTHER, "8K3M-9QX2-H4TC"],
  ] as const) {
    await app.services.devices.register({
      deviceId: id,
      hardwareRev: "revA",
      firmwareVersion: "0.1.0",
      claimCode: normalizeClaimCode(code),
    });
  }
  await app.api.claimDevice(auth, {
    deviceId: DEVICE,
    claimCode: "7K3M9QX2H4TB",
    vehicleId: car.id,
    locationConsent: false,
  });
  return { app, auth, authB, carId: car.id };
}

describe("SMS key delivery", () => {
  it("is off by default (SMS_KEY_VAULT=none): status says so, delivery is 503", async () => {
    const { app, auth } = await setup({});
    const status = await app.api.smsKeyStatus(auth, DEVICE);
    expect(status.enabled).toBe(false);
    expect(status.epoch).toBe(1);
    expect(status.kid).toBe(userKid(app.services.keys, DEVICE, auth.userId, 1));
    const p = await proof(app, auth, stepUpSmsKeyPurpose(DEVICE));
    expect(await errorCode(app.api.issueSmsKey(auth, DEVICE, p))).toBe("503 sms_keys_not_configured");
  });

  it("delivers K_user = HKDF(K_dev, user, epoch) with the command kid, only with a step-up proof", async () => {
    const { app, auth } = await setup();
    const t0 = app.clock.now();
    expect(await errorCode(app.api.issueSmsKey(auth, DEVICE))).toBe("403 step_up_required");
    const wrongDevice = await proof(app, auth, stepUpSmsKeyPurpose(OTHER));
    expect(await errorCode(app.api.issueSmsKey(auth, DEVICE, wrongDevice))).toBe("403 step_up_invalid");

    const grant = await app.api.issueSmsKey(
      auth,
      DEVICE,
      await proof(app, auth, stepUpSmsKeyPurpose(DEVICE)),
    );
    const expected = deriveUserKey(hexToBytes(K_DEV_HEX), auth.userId, 1);
    expect(bytesToHex(base64urlDecode(grant.key))).toBe(bytesToHex(expected));
    expect(grant).toEqual({
      deviceId: DEVICE,
      kid: userKid(app.services.keys, DEVICE, auth.userId, 1),
      epoch: 1,
      key: grant.key,
      ctrFloor: Math.floor(t0 / 1000),
      issuedAt: t0,
    });
    expect((await app.api.smsKeyStatus(auth, DEVICE)).kid).toBe(grant.kid);
    // Never logged.
    expect(app.logger.text()).not.toContain(grant.key);
    expect(app.logger.text()).not.toContain(K_DEV_HEX);
  });

  it("matches the spec vector for the vector's own user and epoch", async () => {
    const deriver = LocalDevSmsKeyDeriver.fromJson(JSON.stringify({ [DEVICE]: K_DEV_HEX }));
    const key = await deriver.deriveUserKey(DEVICE, "u_7f3a", 1);
    expect(bytesToHex(key ?? new Uint8Array(0))).toBe(
      "5c179a568f4edc81b67a2329375fffd8f9dc0a096ea013ab3628078adb72876d",
    );
    expect(await deriver.deriveUserKey(OTHER, "u_7f3a", 1)).toBeNull();
  });

  it("only the current owner gets it; other devices and users are 404", async () => {
    const { app, authB } = await setup();
    expect(await errorCode(app.api.smsKeyStatus(authB, DEVICE))).toBe("404 not_found");
    expect(await errorCode(app.api.smsKeyStatus(authB, "bad id"))).toBe("400 invalid_id");
    const p = await proof(app, authB, stepUpSmsKeyPurpose(DEVICE));
    expect(await errorCode(app.api.issueSmsKey(authB, DEVICE, p))).toBe("404 not_found");
  });

  it("a new ownership period (unbind, claim again) gives a new epoch, kid and key", async () => {
    const { app, auth, carId } = await setup();
    const first = await app.api.issueSmsKey(
      auth,
      DEVICE,
      await proof(app, auth, stepUpSmsKeyPurpose(DEVICE)),
    );
    await app.api.unbindDevice(auth, DEVICE, await proof(app, auth, stepUpUnbindPurpose(DEVICE)));
    expect(await errorCode(app.api.smsKeyStatus(auth, DEVICE))).toBe("404 not_found");
    await app.api.claimDevice(auth, {
      deviceId: DEVICE,
      claimCode: "7K3M9QX2H4TB",
      vehicleId: carId,
      locationConsent: false,
    });
    app.clock.advance(5_000);
    const second = await app.api.issueSmsKey(
      auth,
      DEVICE,
      await proof(app, auth, stepUpSmsKeyPurpose(DEVICE)),
    );
    expect(second.epoch).toBe(2);
    expect(second.kid).not.toBe(first.kid);
    expect(second.key).not.toBe(first.key);
    expect(second.ctrFloor).toBeGreaterThan(first.ctrFloor);
  });

  it("is rate-limited per user and device", async () => {
    const { app, auth } = await setup({ ...LOCAL_DEV, SMS_KEY_MAX_ISSUES_PER_HOUR: "2" });
    for (let i = 0; i < 2; i++) {
      await app.api.issueSmsKey(auth, DEVICE, await proof(app, auth, stepUpSmsKeyPurpose(DEVICE)));
    }
    const p = await proof(app, auth, stepUpSmsKeyPurpose(DEVICE));
    expect(await errorCode(app.api.issueSmsKey(auth, DEVICE, p))).toBe("429 rate_limited");
  });
});

describe("SMS key vault configuration", () => {
  it("local-dev needs a file, is refused in production and must match the configured vault", async () => {
    expect(() => testConfig({ SMS_KEY_VAULT: "local-dev" })).toThrow(/SMS_KEY_DEV_FILE/);
    expect(() => testConfig({ SMS_KEY_DEV_FILE: "/x.json" })).toThrow(/SMS_KEY_DEV_FILE/);
    expect(() => testConfig({ SMS_KEY_VAULT: "aws-kms" })).toThrow(/SMS_KEY_VAULT/);
    expect(testConfig().smsKeys.vault).toBe("none");
    expect(testConfig().stepUp.required).toBe(true);
    expect(testConfig({ STEP_UP_REQUIRED: "0" }).stepUp.required).toBe(false);
    expect(() => testConfig({ STEP_UP_CHALLENGE_TTL_SECONDS: "120" })).toThrow(
      /STEP_UP_CHALLENGE_TTL_SECONDS/,
    );

    const dev = LocalDevSmsKeyDeriver.fromJson(JSON.stringify({ [DEVICE]: K_DEV_HEX }));
    expect(() => createServices(testConfig(), { sms: new OutboxSmsSender(), smsKeyDeriver: dev })).toThrow(
      /SMS_KEY_VAULT=none/,
    );
    expect(() => createServices(testConfig(LOCAL_DEV), { sms: new OutboxSmsSender() })).toThrow(
      /SMS_KEY_VAULT=local-dev/,
    );
    expect(() => LocalDevSmsKeyDeriver.fromJson('{"OBDA1":"zz"}')).toThrow(/SMS_KEY_DEV_FILE/);
    // The message never echoes the file's content.
    expect(() => LocalDevSmsKeyDeriver.fromJson('{"OBDA1":"s3cr3t-value"}')).toThrow(/^(?!.*s3cr3t)/);
    expect((await createSmsKeyDeriver(testConfig().smsKeys)).name).toBe("none");
  });
});
