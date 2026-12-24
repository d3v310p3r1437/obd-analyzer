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
  it("production refuses delivering SMS keys without the kid table sync (no way to revoke a lost phone)", () => {
    const smsKey = (env: Record<string, string>) =>
      problems(env).some((p) => p.startsWith("SMS_KEY_VAULT: delivering"));
    expect(smsKey({ ...PROD, SMS_KEY_VAULT: "local-dev", SMS_KEY_DEV_FILE: "/k.json" })).toBe(true);
    expect(
      smsKey({ ...PROD, SMS_KEY_VAULT: "local-dev", SMS_KEY_DEV_FILE: "/k.json", KID_SYNC: "off" }),
    ).toBe(true);
    expect(smsKey({ ...PROD, SMS_KEY_VAULT: "local-dev", SMS_KEY_DEV_FILE: "/k.json", KID_SYNC: "on" })).toBe(
      false,
    );
    expect(smsKey({ ...PROD })).toBe(false); // no vault, nothing to revoke
    // Development keeps working without it (tests, the local-dev vault).
    expect(smsKey({ NODE_ENV: "development", SMS_KEY_VAULT: "local-dev", SMS_KEY_DEV_FILE: "/k.json" })).toBe(
      false,
    );
  });

  it("keeps the StarLine path off and refuses to turn it on", () => {
    expect(testConfig().remoteStart.starline.enabled).toBe(false);
    expect(problems({ NODE_ENV: "development", REMOTE_START_STARLINE: "1" }).join("\n")).toMatch(
      /REMOTE_START_STARLINE/,
    );
  });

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

  it("requires step-up by default and refuses to turn it off in production", () => {
    expect(testConfig().stepUp.required).toBe(true);
    expect(loadConfig({ NODE_ENV: "development" }).stepUp.required).toBe(true);
    expect(loadConfig({ NODE_ENV: "development", STEP_UP_REQUIRED: "0" }).stepUp.required).toBe(false);
    expect(problems({ ...PROD, STEP_UP_REQUIRED: "0" }).some((p) => p.startsWith("STEP_UP_REQUIRED"))).toBe(
      true,
    );
    expect(problems(PROD).some((p) => p.startsWith("STEP_UP_REQUIRED"))).toBe(false);
  });

  it("has server-wide SMS caps for login codes", () => {
    const config = testConfig();
    expect(config.auth.otpMaxSendsGlobalPerHour).toBe(200);
    expect(config.auth.otpMaxSendsGlobalPerDay).toBe(1000);
    expect(
      problems({
        NODE_ENV: "development",
        OTP_MAX_SENDS_GLOBAL_PER_HOUR: "50",
        OTP_MAX_SENDS_GLOBAL_PER_DAY: "10",
      }).some((p) => p.startsWith("OTP_MAX_SENDS_GLOBAL_PER_HOUR")),
    ).toBe(true);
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

  it("keeps devices in memory, no broker and no database by default", () => {
    for (const config of [testConfig(), loadConfig({ NODE_ENV: "development" })]) {
      expect(config.deviceStore).toBe("memory");
      expect(config.database.url).toBeNull();
      expect(config.mqtt.mode).toBe("none");
      expect(config.mqtt.url).toBeNull();
    }
    expect(testConfig().jobs.scheduler).toBe("none");
    const dev = loadConfig({ NODE_ENV: "development" });
    expect(dev.jobs.scheduler).toBe("interval");
    expect(dev.jobs.offlineSweepIntervalMs).toBe(5 * 60_000);
    expect(dev.jobs.retentionPurgeIntervalMs).toBe(24 * 60 * 60_000);
    expect(dev.database.migrateOnStart).toBe(true);
    expect(dev.mqtt.clientId).toMatch(/^obda-backend-bridge-[0-9a-f]{8}$/);
    expect(problems({ NODE_ENV: "test", SCHEDULER: "cron" }).some((p) => p.startsWith("SCHEDULER"))).toBe(
      true,
    );
    expect(
      problems({ NODE_ENV: "test", OFFLINE_SWEEP_INTERVAL_SECONDS: "5" }).some((p) =>
        p.startsWith("OFFLINE_SWEEP_INTERVAL_SECONDS"),
      ),
    ).toBe(true);
  });

  it("DATA_STORE=postgres: one URL for both stores; postgres devices need postgres users", () => {
    const has = (env: Record<string, string>, name: string) => problems(env).some((p) => p.startsWith(name));
    const url = "postgres://obda:pw@127.0.0.1:5432/obda";
    expect(has({ NODE_ENV: "development", DATA_STORE: "postgres" }, "DATABASE_URL")).toBe(true);
    expect(has({ NODE_ENV: "development", DATA_STORE: "mongo" }, "DATA_STORE")).toBe(true);
    const data = loadConfig({ NODE_ENV: "development", DATA_STORE: "postgres", DATABASE_URL: url });
    expect(data.dataStore).toBe("postgres");
    expect(data.deviceStore).toBe("memory");
    expect(data.database.url).toBe(url);
    expect(loadConfig({ NODE_ENV: "development" }).database.url).toBeNull();
    // devices.user_id references users: PostgreSQL devices with in-memory users are refused.
    expect(
      has({ NODE_ENV: "development", DEVICE_STORE: "postgres", DATABASE_URL: url }, "DEVICE_STORE"),
    ).toBe(true);

    // Production: both stores persistent, TLS verified (part 2's rule, unchanged).
    const prod = { ...PROD, DATA_STORE: "postgres", DEVICE_STORE: "postgres" };
    const remote = "postgres://obda:hunter2-secret@db.example.mn:5432/obda";
    expect(has({ ...prod, DATABASE_URL: remote }, "DATABASE_URL")).toBe(true);
    const ok = problems({ ...prod, DATABASE_URL: `${remote}?sslmode=verify-full` });
    expect(ok.filter((p) => /^(DATA_STORE|DEVICE_STORE|DATABASE_URL)/.test(p))).toEqual([]);
    expect(has({ ...PROD, DATA_STORE: "postgres", DATABASE_URL: url }, "DEVICE_STORE")).toBe(true);
    expect(has({ ...PROD, DEVICE_STORE: "memory" }, "DEVICE_STORE")).toBe(true);
  });

  it("DEVICE_STORE=postgres needs a postgres URL; production needs verified TLS to it", () => {
    const has = (env: Record<string, string>, name: string) => problems(env).some((p) => p.startsWith(name));
    const pg = { NODE_ENV: "development", DATA_STORE: "postgres", DEVICE_STORE: "postgres" };
    expect(has(pg, "DATABASE_URL")).toBe(true);
    expect(has({ ...pg, DATABASE_URL: "mysql://db/obda" }, "DATABASE_URL")).toBe(true);
    expect(has({ ...pg, DATABASE_URL: "not a url" }, "DATABASE_URL")).toBe(true);
    const ok = loadConfig({ ...pg, DATABASE_URL: "postgres://obda:pw@127.0.0.1:5432/obda" });
    expect(ok.deviceStore).toBe("postgres");
    expect(ok.database.url).toBe("postgres://obda:pw@127.0.0.1:5432/obda");
    expect(has({ ...pg, DEVICE_STORE: "mongo" }, "DEVICE_STORE")).toBe(true);

    const prod = { ...PROD, DATA_STORE: "postgres", DEVICE_STORE: "postgres" };
    const secretUrl = "postgres://obda:hunter2-secret@db.example.mn:5432/obda";
    expect(has({ ...prod, DATABASE_URL: secretUrl }, "DATABASE_URL")).toBe(true);
    expect(has({ ...prod, DATABASE_URL: `${secretUrl}?sslmode=require` }, "DATABASE_URL")).toBe(true);
    expect(has({ ...prod, DATABASE_URL: `${secretUrl}?sslmode=verify-full` }, "DATABASE_URL")).toBe(false);
    expect(has({ ...prod, DATABASE_URL: "postgres://obda@127.0.0.1/obda" }, "DATABASE_URL")).toBe(false);
    // The URL (with its password) never appears in an error.
    expect(problems({ ...prod, DATABASE_URL: secretUrl }).join("\n")).not.toContain("hunter2");
    // Production does not migrate on start unless asked.
    expect(loadConfig({ NODE_ENV: "development", DB_MIGRATE_ON_START: "0" }).database.migrateOnStart).toBe(
      false,
    );
  });

  it("the MQTT bridge needs mTLS: client certificate always, broker CA in production", () => {
    const has = (env: Record<string, string>, name: string) => problems(env).some((p) => p.startsWith(name));
    const dev = { NODE_ENV: "development", MQTT_BRIDGE: "mqtt" };
    const certs = { MQTT_CERT_FILE: "/etc/obda/bridge.pem", MQTT_KEY_FILE: "/etc/obda/bridge.key" };
    expect(has(dev, "MQTT_URL")).toBe(true);
    expect(has({ ...dev, MQTT_URL: "https://broker:8883" }, "MQTT_URL")).toBe(true);
    expect(has({ ...dev, MQTT_URL: "mqtts://u:p@broker:8883", ...certs }, "MQTT_URL")).toBe(true);
    // TLS without a client certificate is refused: the broker authenticates the backend by certificate.
    expect(has({ ...dev, MQTT_URL: "mqtts://broker.example.mn:8883" }, "MQTT_CERT_FILE")).toBe(true);
    const tls = loadConfig({ ...dev, MQTT_URL: "mqtts://broker.example.mn:8883", ...certs });
    expect(tls.mqtt).toMatchObject({
      mode: "mqtt",
      url: "mqtts://broker.example.mn:8883",
      certFile: "/etc/obda/bridge.pem",
      keyFile: "/etc/obda/bridge.key",
      caFile: null,
    });
    // Plain MQTT only to a loopback broker, and never in production.
    expect(has({ ...dev, MQTT_URL: "mqtt://broker.example.mn:1883" }, "MQTT_URL")).toBe(true);
    expect(has({ ...dev, MQTT_URL: "mqtt://127.0.0.1:1883" }, "MQTT_URL")).toBe(false);
    expect(has({ ...dev, MQTT_URL: "mqtt://[::1]:1883" }, "MQTT_URL")).toBe(false);
    const prod = { ...PROD, MQTT_BRIDGE: "mqtt" };
    expect(has({ ...prod, MQTT_URL: "mqtt://127.0.0.1:1883" }, "MQTT_URL")).toBe(true);
    expect(has({ ...prod, MQTT_URL: "mqtts://broker.example.mn:8883", ...certs }, "MQTT_CA_FILE")).toBe(true);
    expect(
      has(
        { ...prod, MQTT_URL: "mqtts://broker.example.mn:8883", ...certs, MQTT_CA_FILE: "/etc/obda/ca.pem" },
        "MQTT",
      ),
    ).toBe(false);
    expect(has({ ...dev, MQTT_CLIENT_ID: "bad id!" }, "MQTT_CLIENT_ID")).toBe(true);
  });

  it("CORS is off by default and takes only exact secure origins", () => {
    const has = (env: Record<string, string>) =>
      problems(env).some((p) => p.startsWith("CORS_ALLOWED_ORIGINS"));
    expect(loadConfig({ NODE_ENV: "development" }).corsAllowedOrigins).toEqual([]);
    expect(
      loadConfig({
        NODE_ENV: "development",
        CORS_ALLOWED_ORIGINS: "https://obda-pilot.vercel.app, https://app.example.mn,https://app.example.mn",
      }).corsAllowedOrigins,
    ).toEqual(["https://obda-pilot.vercel.app", "https://app.example.mn"]);
    for (const bad of [
      "*",
      "https://app.example.mn/",
      "https://app.example.mn/path",
      "http://app.example.mn",
      "https://*.vercel.app",
      "app.example.mn",
    ]) {
      expect(has({ NODE_ENV: "development", CORS_ALLOWED_ORIGINS: bad })).toBe(true);
    }
    expect(has({ NODE_ENV: "development", CORS_ALLOWED_ORIGINS: "http://localhost:8081" })).toBe(false);
    expect(has({ ...PROD, CORS_ALLOWED_ORIGINS: "http://localhost:8081" })).toBe(true);
  });

  it("PILOT_MODE: a development server with safety rails", () => {
    const pilot = {
      NODE_ENV: "development",
      PILOT_MODE: "1",
      HOST: "0.0.0.0",
      ALLOW_DEV_SMS: "1",
      SMS_PROVIDER: "console",
      SERVER_SECRET: TEST_SECRET,
      DATA_STORE: "postgres",
      DEVICE_STORE: "postgres",
      DATABASE_URL:
        "postgres://u:pw@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=/etc/secrets/supabase-ca.crt",
    };
    const ok = loadConfig(pilot);
    expect(ok.pilot).toBe(true);
    expect(ok.commands.signer).toBe("none");
    expect(ok.mqtt.mode).toBe("none");
    expect(loadConfig({ NODE_ENV: "development" }).pilot).toBe(false);
    const refused = (overrides: Record<string, string>, name: string) =>
      problems({ ...pilot, ...overrides }).some((p) => p.startsWith(name));
    expect(refused({ NODE_ENV: "production" }, "PILOT_MODE")).toBe(true);
    expect(refused({ SERVER_SECRET: "" }, "PILOT_MODE")).toBe(true);
    expect(refused({ DATA_STORE: "memory", DEVICE_STORE: "memory" }, "PILOT_MODE")).toBe(true);
    expect(refused({ SMS_PROVIDER: "outbox" }, "PILOT_MODE")).toBe(true);
    expect(refused({ COMMAND_SIGNER: "local-dev", COMMAND_SIGNER_KEY_FILE: "/k.pem" }, "PILOT_MODE")).toBe(
      true,
    );
    expect(refused({ SMS_KEY_VAULT: "local-dev", SMS_KEY_DEV_FILE: "/k.json" }, "PILOT_MODE")).toBe(true);
    expect(refused({ STEP_UP_REQUIRED: "0" }, "PILOT_MODE")).toBe(true);
    expect(refused({ MQTT_BRIDGE: "mqtt", MQTT_URL: "mqtt://127.0.0.1:1883" }, "PILOT_MODE")).toBe(true);
    // Verified TLS to a remote database, as in production.
    const noVerify = pilot.DATABASE_URL.replace("verify-full", "require");
    expect(refused({ DATABASE_URL: noVerify }, "DATABASE_URL")).toBe(true);
    expect(problems({ ...pilot, PILOT_MODE: "0", DATABASE_URL: noVerify })).toEqual([]);
    // The dev sender still needs ALLOW_DEV_SMS on a public HOST.
    expect(refused({ ALLOW_DEV_SMS: "0" }, "SMS_PROVIDER")).toBe(true);
  });

  it("the composition root refuses DATA_STORE=postgres without PostgreSQL data stores", () => {
    const config = { ...testConfig(), dataStore: "postgres" as const };
    expect(() => createServices(config, { sms: new OutboxSmsSender() })).toThrow(/DATA_STORE=postgres/);
  });

  it("the composition root refuses DEVICE_STORE=postgres without PostgreSQL stores", () => {
    const config = { ...testConfig(), deviceStore: "postgres" as const };
    expect(() => createServices(config, { sms: new OutboxSmsSender() })).toThrow(/DEVICE_STORE=postgres/);
  });
});
