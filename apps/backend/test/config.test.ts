import { describe, expect, it } from "vitest";
import { ConsoleSmsSender, OutboxSmsSender, createSmsSender } from "../src/adapters/sms.js";
import { createServices } from "../src/app.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { RecordingLogger, TEST_SECRET, testConfig } from "./helpers.js";

const PROD = { NODE_ENV: "production", SERVER_SECRET: TEST_SECRET };

function problems(env: Record<string, string>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe("configuration", () => {
  it("has the documented defaults", () => {
    const config = testConfig();
    expect(config.auth.otpTtlMs).toBe(5 * 60_000);
    expect(config.auth.otpMaxAttempts).toBe(5);
    expect(config.auth.allowedCountryCodes).toEqual(["976"]);
    expect(config.smsProvider).toBe("outbox");
    const dev = loadConfig({ NODE_ENV: "development" });
    expect(dev.smsProvider).toBe("console");
    expect(dev.serverSecretEphemeral).toBe(true);
    expect(dev.host).toBe("127.0.0.1");
  });

  it("requires NODE_ENV to be set explicitly to a known value", () => {
    expect(problems({}).some((p) => p.startsWith("NODE_ENV"))).toBe(true);
    expect(problems({ NODE_ENV: "" }).some((p) => p.startsWith("NODE_ENV"))).toBe(true);
    expect(problems({ NODE_ENV: "staging" }).some((p) => p.startsWith("NODE_ENV"))).toBe(true);
    for (const env of ["development", "test"]) expect(problems({ NODE_ENV: env })).toEqual([]);
  });

  it("refuses the dev SMS senders on a non-loopback HOST unless ALLOW_DEV_SMS=1", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com"]) {
      for (const provider of ["console", "outbox"]) {
        const env = { NODE_ENV: "development", HOST: host, SMS_PROVIDER: provider };
        expect(problems(env).some((p) => p.startsWith("SMS_PROVIDER"))).toBe(true);
        expect(problems({ ...env, ALLOW_DEV_SMS: "1" })).toEqual([]);
      }
    }
    for (const host of ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost"]) {
      expect(problems({ NODE_ENV: "development", HOST: host })).toEqual([]);
    }
    expect(
      problems({ NODE_ENV: "development", ALLOW_DEV_SMS: "yes" }).some((p) => p.startsWith("ALLOW_DEV_SMS")),
    ).toBe(true);
    // ALLOW_DEV_SMS never unlocks production.
    expect(
      problems({ ...PROD, HOST: "0.0.0.0", ALLOW_DEV_SMS: "1" }).some((p) => p.startsWith("SMS_PROVIDER")),
    ).toBe(true);
  });

  it("the composition root refuses a dev sender on a non-loopback host", () => {
    const config = { ...testConfig(), host: "0.0.0.0" };
    expect(() => createServices(config, { sms: new OutboxSmsSender() })).toThrow(/loopback/);
    expect(() =>
      createServices({ ...config, allowDevSms: true }, { sms: new OutboxSmsSender() }),
    ).not.toThrow();
  });

  it("production refuses the dev SMS senders", () => {
    for (const provider of ["console", "outbox"]) {
      expect(problems({ ...PROD, SMS_PROVIDER: provider }).some((p) => p.startsWith("SMS_PROVIDER"))).toBe(
        true,
      );
    }
    // No provider configured at all is refused too.
    expect(problems(PROD).some((p) => p.startsWith("SMS_PROVIDER"))).toBe(true);
    expect(problems({ ...PROD, SMS_PROVIDER: "twilio" }).some((p) => p.startsWith("SMS_PROVIDER"))).toBe(
      true,
    );
  });

  it("production refuses a missing or short secret and the in-memory store", () => {
    const missing = problems({ NODE_ENV: "production" });
    expect(missing.some((p) => p.startsWith("SERVER_SECRET"))).toBe(true);
    expect(missing.some((p) => p.startsWith("DATA_STORE"))).toBe(true);
    expect(
      problems({ NODE_ENV: "development", SERVER_SECRET: "short" }).some((p) =>
        p.startsWith("SERVER_SECRET"),
      ),
    ).toBe(true);
  });

  it("error messages name variables, never values", () => {
    const secret = "s3cr3t-value-that-must-not-leak";
    const all = problems({ NODE_ENV: "production", SERVER_SECRET: secret, SMS_PROVIDER: "console" }).join(
      "\n",
    );
    expect(all).not.toContain(secret);
  });

  it("dev SMS senders cannot be created in production", () => {
    const logger = new RecordingLogger();
    expect(() => new ConsoleSmsSender(logger, "production")).toThrow();
    expect(() => createSmsSender("console", "production", logger)).toThrow();
    expect(() => createSmsSender("outbox", "production", logger)).toThrow();
    expect(createSmsSender("outbox", "test", logger)).toBeInstanceOf(OutboxSmsSender);
    // Anything but an explicit development/test environment is refused too.
    for (const env of [undefined, "", "staging"]) {
      expect(() => new ConsoleSmsSender(logger, env)).toThrow();
      expect(() => createSmsSender("console", env as string, logger)).toThrow();
      expect(() => createSmsSender("outbox", env as string, logger)).toThrow();
    }
  });

  it("the composition root refuses a non-production sender in production", () => {
    const config = { ...testConfig(), env: "production" as const };
    expect(() => createServices(config, { sms: new OutboxSmsSender() })).toThrow(/not production-ready/);
  });

  it("the console sender masks the phone number", async () => {
    const logger = new RecordingLogger();
    await new ConsoleSmsSender(logger, "development").sendOtp("+97699112233", "123456", 300);
    expect(logger.text()).not.toContain("99112233");
    expect(logger.text()).toContain("+976****2233");
  });
});
