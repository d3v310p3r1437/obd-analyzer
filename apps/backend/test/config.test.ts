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
    expect(loadConfig({}).smsProvider).toBe("console");
    expect(loadConfig({}).serverSecretEphemeral).toBe(true);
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
    expect(problems({ SERVER_SECRET: "short" }).some((p) => p.startsWith("SERVER_SECRET"))).toBe(true);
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
