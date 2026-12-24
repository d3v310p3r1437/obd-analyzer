import { describe, expect, it } from "vitest";
import { createBackground } from "../src/jobs/background.js";
import { IP_A, PHONE_A, PHONE_B, createTestApp, errorCode } from "./helpers.js";

const MINUTE = 60_000;

describe("OTP request", () => {
  it("sends a 6-digit code and stores only its hash", async () => {
    const app = createTestApp();
    const result = await app.services.otp.requestCode({ phone: "9911 2233", ip: IP_A });
    expect(result).toEqual({ retryAfterSeconds: 60, expiresInSeconds: 300 });
    expect(app.sms.messages).toHaveLength(1);
    const msg = app.sms.messages[0]!;
    expect(msg.to).toBe(PHONE_A); // default country +976
    expect(msg.code).toMatch(/^\d{6}$/);

    const stored = app.repos.otpChallenges.dump();
    expect(stored).toHaveLength(1);
    const dump = JSON.stringify(stored);
    expect(dump).not.toContain(msg.code);
    expect(dump).not.toContain("99112233");
    expect(stored[0]!.codeHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses invalid and foreign numbers", async () => {
    const app = createTestApp();
    expect(await errorCode(app.services.otp.requestCode({ phone: "12345", ip: IP_A }))).toBe(
      "400 invalid_phone",
    );
    expect(await errorCode(app.services.otp.requestCode({ phone: "+14155550100", ip: IP_A }))).toBe(
      "400 phone_not_supported",
    );
    expect(app.sms.messages).toHaveLength(0);
  });

  it("enforces the resend cooldown", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    expect(await errorCode(app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A }))).toBe(
      "429 rate_limited",
    );
    app.clock.advance(MINUTE);
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    expect(app.sms.messages).toHaveLength(2);
  });

  it("limits sends per phone per hour", async () => {
    const app = createTestApp();
    for (let i = 0; i < 5; i++) {
      await app.services.otp.requestCode({ phone: PHONE_A, ip: `192.0.2.${i + 1}` });
      app.clock.advance(MINUTE);
    }
    expect(await errorCode(app.services.otp.requestCode({ phone: PHONE_A, ip: "192.0.2.99" }))).toBe(
      "429 rate_limited",
    );
    app.clock.advance(60 * MINUTE);
    await app.services.otp.requestCode({ phone: PHONE_A, ip: "192.0.2.99" });
  });

  it("limits sends per IP, with IPv6 counted per /64", async () => {
    const app = createTestApp({ OTP_MAX_SENDS_PER_IP_PER_HOUR: "2" });
    await app.services.otp.requestCode({ phone: "+97699000001", ip: "2001:db8:1:2::1" });
    await app.services.otp.requestCode({ phone: "+97699000002", ip: "2001:db8:1:2::ffff" });
    expect(
      await errorCode(app.services.otp.requestCode({ phone: "+97699000003", ip: "2001:db8:1:2:aaaa::9" })),
    ).toBe("429 rate_limited");
    await app.services.otp.requestCode({ phone: "+97699000003", ip: "2001:db8:1:3::1" });
  });

  it("caps login SMS for the whole server per hour and per day, with an alert at 80 %", async () => {
    const app = createTestApp({ OTP_MAX_SENDS_GLOBAL_PER_HOUR: "5", OTP_MAX_SENDS_GLOBAL_PER_DAY: "8" });
    const send = (i: number) =>
      app.services.otp.requestCode({
        phone: `+9769900${String(i).padStart(4, "0")}`,
        ip: `192.0.2.${i + 1}`,
      });
    for (let i = 0; i < 3; i++) await send(i);
    expect(app.logger.text()).not.toContain("budget 80%");
    await send(3); // 4 of 5 = 80 %
    expect(app.logger.entries.filter((e) => e.message.includes("budget 80%"))).toHaveLength(1);
    expect(app.logger.entries.find((e) => e.message.includes("budget 80%"))?.fields).toMatchObject({
      window: "hour",
      limit: 5,
    });
    await send(4);
    expect(await errorCode(send(5))).toBe("429 rate_limited");
    expect(await errorCode(send(6))).toBe("429 rate_limited");
    expect(app.logger.entries.filter((e) => e.message.includes("budget used up"))).toHaveLength(1);
    expect(app.sms.messages).toHaveLength(5);
    // The next hour: the daily budget (8) still counts what the hour used.
    app.clock.advance(60 * MINUTE);
    for (let i = 7; i < 10; i++) await send(i);
    expect(await errorCode(send(10))).toBe("429 rate_limited");
    expect(app.sms.messages).toHaveLength(8);
    expect(app.logger.text()).not.toContain("99000");
  });

  it("drops the challenge when the SMS provider fails", async () => {
    const app = createTestApp();
    app.sms.failNext = 1;
    expect(await errorCode(app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A }))).toBe(
      "503 sms_unavailable",
    );
    expect(app.repos.otpChallenges.dump()).toHaveLength(0);
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
  });

  it("never logs the code or the phone number", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const code = app.sms.lastCodeFor(PHONE_A)!;
    await app.services.otp.verifyCode({ phone: PHONE_A, code, ip: IP_A });
    const logs = app.logger.text();
    expect(logs).not.toContain(code);
    expect(logs).not.toContain("99112233");
  });
});

describe("OTP verify", () => {
  it("logs in, creates the user once, and the code works only once", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const code = app.sms.lastCodeFor(PHONE_A)!;
    const first = await app.services.otp.verifyCode({ phone: PHONE_A, code, ip: IP_A });
    expect(first.isNewUser).toBe(true);
    expect(await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code, ip: IP_A }))).toBe(
      "401 invalid_code",
    );

    app.clock.advance(MINUTE);
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const second = await app.services.otp.verifyCode({
      phone: PHONE_A,
      code: app.sms.lastCodeFor(PHONE_A)!,
      ip: IP_A,
    });
    expect(second).toEqual({ userId: first.userId, isNewUser: false });
    expect(app.repos.users.count()).toBe(1);
    const user = await app.repos.users.get(first.userId);
    expect(user?.phoneMasked).toBe("+976****2233");
    expect(JSON.stringify(user)).not.toContain("99112233");
  });

  it("expires codes after 5 minutes", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const code = app.sms.lastCodeFor(PHONE_A)!;
    app.clock.advance(5 * MINUTE);
    expect(await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code, ip: IP_A }))).toBe(
      "401 invalid_code",
    );
    expect(app.repos.otpChallenges.dump()).toHaveLength(0);
  });

  it("invalidates the code after 5 wrong attempts", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const code = app.sms.lastCodeFor(PHONE_A)!;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      expect(await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code: wrong, ip: IP_A }))).toBe(
        "401 invalid_code",
      );
    }
    // The right code no longer works: the challenge is gone.
    expect(await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code, ip: IP_A }))).toBe(
      "401 invalid_code",
    );
    expect(app.repos.otpChallenges.dump()).toHaveLength(0);
  });

  it("answers invalid_code when the attempt limit is already exceeded", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const code = app.sms.lastCodeFor(PHONE_A)!;
    // A concurrent burst can push the counter past the limit before the challenge is consumed.
    const [challenge] = app.repos.otpChallenges.dump();
    await app.repos.otpChallenges.put({ ...challenge!, attempts: 5 });
    expect(await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code, ip: IP_A }))).toBe(
      "401 invalid_code",
    );
    expect(app.repos.otpChallenges.dump()).toHaveLength(0);
  });

  it("a new code replaces the old one", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const oldCode = app.sms.lastCodeFor(PHONE_A)!;
    app.clock.advance(MINUTE);
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const newCode = app.sms.lastCodeFor(PHONE_A)!;
    if (oldCode !== newCode) {
      expect(await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code: oldCode, ip: IP_A }))).toBe(
        "401 invalid_code",
      );
    }
    await app.services.otp.verifyCode({ phone: PHONE_A, code: newCode, ip: IP_A });
  });

  it("does not reveal whether a number is registered", async () => {
    const app = createTestApp();
    // A registered user...
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    await app.services.otp.verifyCode({ phone: PHONE_A, code: app.sms.lastCodeFor(PHONE_A)!, ip: IP_A });
    app.clock.advance(MINUTE);

    // ...and an unknown number get the same answers.
    const known = await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    const unknown = await app.services.otp.requestCode({ phone: PHONE_B, ip: IP_A });
    expect(known).toEqual(unknown);
    expect(
      await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code: "123456", ip: IP_A })),
    ).toMatch(/^401 invalid_code$/);
    expect(
      await errorCode(app.services.otp.verifyCode({ phone: PHONE_B, code: "123456", ip: IP_A })),
    ).toMatch(/^401 invalid_code$/);
    // No pending code at all: same answer again.
    expect(
      await errorCode(app.services.otp.verifyCode({ phone: "+97695556677", code: "123456", ip: IP_A })),
    ).toBe("401 invalid_code");
  });

  it("retention deletes abandoned challenges after a day, and the retention job runs it", async () => {
    const app = createTestApp();
    await app.services.otp.requestCode({ phone: PHONE_A, ip: IP_A });
    app.clock.advance(23 * 60 * MINUTE);
    await app.services.otp.requestCode({ phone: PHONE_B, ip: IP_A });
    expect(await app.services.otp.purgeStale()).toBe(0);
    app.clock.advance(2 * 60 * MINUTE);
    const job = createBackground(app.services).jobs.find((j) => j.name === "retention-purge");
    await job?.run();
    expect(app.repos.otpChallenges.dump().map((c) => c.createdAt)).toEqual([
      app.clock.now() - 2 * 60 * MINUTE,
    ]);
    expect(app.logger.entries.find((e) => e.message === "otp retention")?.fields).toEqual({ deleted: 1 });
  });

  it("limits verification attempts per IP", async () => {
    const app = createTestApp({ OTP_MAX_VERIFIES_PER_IP_PER_HOUR: "3" });
    for (let i = 0; i < 3; i++) {
      await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code: "123456", ip: IP_A }));
    }
    expect(await errorCode(app.services.otp.verifyCode({ phone: PHONE_A, code: "123456", ip: IP_A }))).toBe(
      "429 rate_limited",
    );
  });
});
