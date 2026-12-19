import { utf8Encode } from "@obda/core";
import { z } from "zod";
import { randomBytes } from "./shared/crypto.js";

/**
 * Runtime configuration from environment variables. Values marked "owner decision" in README.md are
 * defaults until the owner decides (docs/OWNER-ACTIONS.md).
 */

export interface AuthPolicy {
  otpTtlMs: number;
  otpMaxAttempts: number;
  otpResendCooldownMs: number;
  otpMaxSendsPerPhonePerHour: number;
  otpMaxSendsPerPhonePerDay: number;
  otpMaxSendsPerIpPerHour: number;
  otpMaxVerifiesPerIpPerHour: number;
  allowedCountryCodes: string[];
  accessTokenTtlMs: number;
  refreshTokenTtlMs: number;
  sessionMaxAgeMs: number;
}

export interface ShareLinkPolicy {
  defaultTtlMs: number;
  maxTtlMs: number;
  maxActivePerReport: number;
}

export type SmsProviderName = "console" | "outbox";

export type CertificateIssuerName = "none";
export type AlertNotifierName = "log";

/** Telematics devices, telemetry and alerts (P3-06). Values marked heuristic wait for the owner. */
export interface DevicePolicy {
  /** CA that signs per-device mTLS certificates. "none" = not configured (refused in production). */
  caProvider: CertificateIssuerName;
  /** "log" = log-only (alert id, type, severity) until push/SMS providers are chosen. */
  alertNotifier: AlertNotifierName;
  /** Wrong claim codes for one device before it is locked. */
  claimMaxFailures: number;
  claimLockMs: number;
  /** Claim attempts per user per hour (right or wrong). */
  claimMaxAttemptsPerUserPerHour: number;
  /** Telemetry and alerts older than this are deleted by the retention job (SECURITY.md §6: 90 days). */
  telemetryRetentionMs: number;
  /** Per-device ingest limit (messages per minute, telemetry and events together). */
  telemetryMaxMessagesPerMinute: number;
  /** Largest accepted MQTT payload. */
  telemetryMaxBytes: number;
  /** A sample more than this far in the future (device clock ahead) is refused. */
  telemetryMaxClockAheadMs: number;
  /** A buffered sample older than this is refused. */
  telemetryMaxBacklogMs: number;
  /** Telemetry range queries: default and largest span, default and largest page. */
  rangeDefaultMs: number;
  rangeMaxMs: number;
  pageDefault: number;
  pageMax: number;
}

export const AI_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface AiConfig {
  /** "none": answers from the knowledge base only (default until the owner picks a provider). */
  provider: "none" | "anthropic";
  /** Secret. Never logged; only checked for presence. */
  anthropicApiKey: string | null;
  model: string;
  effort: (typeof AI_EFFORTS)[number];
  timeoutMs: number;
  maxRequestsPerUserPerHour: number;
  /** KB content directory (YAML); null = packages/dtc-kb/data in this repository. */
  kbDataDir: string | null;
}

export interface AppConfig {
  env: "development" | "test" | "production";
  host: string;
  port: number;
  /** Number of trusted reverse proxies in front of the API (for X-Forwarded-For). 0 = connect directly. */
  trustProxyHops: number;
  serverSecret: Uint8Array;
  /** True when no SERVER_SECRET was given and a random one was made (dev/test only). */
  serverSecretEphemeral: boolean;
  smsProvider: SmsProviderName;
  /** ALLOW_DEV_SMS=1: lets a dev SMS sender run on a non-loopback HOST (never in production). */
  allowDevSms: boolean;
  dataStore: "memory";
  auth: AuthPolicy;
  shareLinks: ShareLinkPolicy;
  ai: AiConfig;
  devices: DevicePolicy;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DEFAULT_AUTH_POLICY: AuthPolicy = {
  otpTtlMs: 5 * MINUTE,
  otpMaxAttempts: 5,
  otpResendCooldownMs: 60 * SECOND,
  otpMaxSendsPerPhonePerHour: 5,
  otpMaxSendsPerPhonePerDay: 10,
  otpMaxSendsPerIpPerHour: 20,
  otpMaxVerifiesPerIpPerHour: 60,
  allowedCountryCodes: ["976"],
  accessTokenTtlMs: 15 * MINUTE,
  refreshTokenTtlMs: 30 * DAY,
  sessionMaxAgeMs: 90 * DAY,
};

export const DEFAULT_SHARE_LINK_POLICY: ShareLinkPolicy = {
  defaultTtlMs: 7 * DAY,
  maxTtlMs: 30 * DAY,
  maxActivePerReport: 10,
};

export const DEFAULT_DEVICE_POLICY: DevicePolicy = {
  caProvider: "none",
  alertNotifier: "log",
  claimMaxFailures: 5,
  claimLockMs: HOUR,
  claimMaxAttemptsPerUserPerHour: 10,
  telemetryRetentionMs: 90 * DAY,
  telemetryMaxMessagesPerMinute: 60,
  telemetryMaxBytes: 2048,
  telemetryMaxClockAheadMs: 5 * MINUTE,
  telemetryMaxBacklogMs: 7 * DAY,
  rangeDefaultMs: DAY,
  rangeMaxMs: 31 * DAY,
  pageDefault: 500,
  pageMax: 1000,
};

const seconds = (def: number, min: number, max: number) =>
  z.coerce
    .number()
    .int()
    .min(min / SECOND)
    .max(max / SECOND)
    .default(def / SECOND);
const count = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

const d = DEFAULT_AUTH_POLICY;
const envSchema = z.object({
  // No default: a server with NODE_ENV unset must not quietly run as development.
  NODE_ENV: z.enum(["development", "test", "production"], "must be set to development, test or production"),
  HOST: z.string().min(1).default("127.0.0.1"),
  PORT: count(3000, 1, 65535),
  TRUST_PROXY_HOPS: count(0, 0, 5),
  SERVER_SECRET: z.string().optional(),
  SMS_PROVIDER: z.string().optional(),
  ALLOW_DEV_SMS: z.enum(["0", "1"], "must be 0 or 1").default("0"),
  DATA_STORE: z.string().default("memory"),
  OTP_TTL_SECONDS: seconds(d.otpTtlMs, MINUTE, 15 * MINUTE),
  OTP_MAX_ATTEMPTS: count(d.otpMaxAttempts, 1, 10),
  OTP_RESEND_COOLDOWN_SECONDS: seconds(d.otpResendCooldownMs, 10 * SECOND, 10 * MINUTE),
  OTP_MAX_SENDS_PER_PHONE_PER_HOUR: count(d.otpMaxSendsPerPhonePerHour, 1, 20),
  OTP_MAX_SENDS_PER_PHONE_PER_DAY: count(d.otpMaxSendsPerPhonePerDay, 1, 50),
  OTP_MAX_SENDS_PER_IP_PER_HOUR: count(d.otpMaxSendsPerIpPerHour, 1, 10_000),
  OTP_MAX_VERIFIES_PER_IP_PER_HOUR: count(d.otpMaxVerifiesPerIpPerHour, 1, 10_000),
  OTP_ALLOWED_COUNTRY_CODES: z
    .string()
    .regex(/^[1-9]\d{0,2}(,[1-9]\d{0,2})*$/, "comma-separated country calling codes, e.g. 976")
    .default(d.allowedCountryCodes.join(",")),
  ACCESS_TOKEN_TTL_SECONDS: seconds(d.accessTokenTtlMs, MINUTE, HOUR),
  REFRESH_TOKEN_TTL_SECONDS: seconds(d.refreshTokenTtlMs, HOUR, 180 * DAY),
  SESSION_MAX_AGE_SECONDS: seconds(d.sessionMaxAgeMs, DAY, 365 * DAY),
  SHARE_LINK_DEFAULT_TTL_SECONDS: seconds(DEFAULT_SHARE_LINK_POLICY.defaultTtlMs, HOUR, 30 * DAY),
  SHARE_LINK_MAX_TTL_SECONDS: seconds(DEFAULT_SHARE_LINK_POLICY.maxTtlMs, HOUR, 90 * DAY),
  AI_PROVIDER: z.enum(["none", "anthropic"], "must be none or anthropic").default("none"),
  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MODEL: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,63}$/, "a model id such as claude-opus-5-5")
    .default("claude-opus-5-5"),
  AI_EFFORT: z.enum(AI_EFFORTS, `must be one of ${AI_EFFORTS.join(", ")}`).default("medium"),
  AI_TIMEOUT_SECONDS: seconds(60 * SECOND, 5 * SECOND, 5 * MINUTE),
  AI_MAX_REQUESTS_PER_USER_PER_HOUR: count(20, 1, 1000),
  KB_DATA_DIR: z.string().min(1).optional(),
  DEVICE_CA_PROVIDER: z.enum(["none"], "must be none (no CA is integrated yet)").default("none"),
  ALERT_NOTIFIER: z.enum(["log"], "must be log (no push/SMS provider is integrated yet)").default("log"),
  TELEMETRY_RETENTION_DAYS: count(90, 1, 3650),
  TELEMETRY_MAX_MESSAGES_PER_DEVICE_PER_MINUTE: count(
    DEFAULT_DEVICE_POLICY.telemetryMaxMessagesPerMinute,
    1,
    600,
  ),
});

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

const DEV_SMS_PROVIDERS: readonly string[] = ["console", "outbox"];

/** True when `host` only accepts connections from this machine (127.0.0.0/8, ::1, localhost). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "localhost" || h === "::1" || h === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * Parses and checks the environment. Error messages name variables, never their values.
 * Production refuses to start until the owner decisions it depends on are made:
 * a real SMS provider and a persistent data store.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));
  }
  const e = parsed.data;
  const production = e.NODE_ENV === "production";
  const problems: string[] = [];

  let serverSecret: Uint8Array;
  let serverSecretEphemeral = false;
  if (e.SERVER_SECRET !== undefined && e.SERVER_SECRET.length > 0) {
    serverSecret = utf8Encode(e.SERVER_SECRET);
    if (serverSecret.length < 32) problems.push("SERVER_SECRET: must be at least 32 bytes");
  } else if (production) {
    problems.push("SERVER_SECRET: required in production");
    serverSecret = new Uint8Array(0);
  } else {
    serverSecret = randomBytes(32);
    serverSecretEphemeral = true;
  }

  const smsProvider = e.SMS_PROVIDER ?? (e.NODE_ENV === "test" ? "outbox" : "console");
  if (!DEV_SMS_PROVIDERS.includes(smsProvider)) {
    problems.push(`SMS_PROVIDER: unknown provider (available: ${DEV_SMS_PROVIDERS.join(", ")})`);
  } else if (production) {
    problems.push(
      "SMS_PROVIDER: no production SMS provider is integrated yet (owner decision, docs/OWNER-ACTIONS.md); " +
        "the dev senders are refused in production",
    );
  } else if (!isLoopbackHost(e.HOST) && e.ALLOW_DEV_SMS !== "1") {
    problems.push(
      "SMS_PROVIDER: the dev senders print or keep codes and are refused on a non-loopback HOST " +
        "(set ALLOW_DEV_SMS=1 only for a private test network)",
    );
  }

  if (e.DATA_STORE !== "memory") {
    problems.push("DATA_STORE: only 'memory' exists (the PostgreSQL adapter waits for the hosting decision)");
  } else if (production) {
    problems.push("DATA_STORE: the in-memory store loses all data on restart and is refused in production");
  }

  if (e.SHARE_LINK_DEFAULT_TTL_SECONDS > e.SHARE_LINK_MAX_TTL_SECONDS) {
    problems.push("SHARE_LINK_DEFAULT_TTL_SECONDS: must not exceed SHARE_LINK_MAX_TTL_SECONDS");
  }
  if (e.ACCESS_TOKEN_TTL_SECONDS >= e.REFRESH_TOKEN_TTL_SECONDS) {
    problems.push("ACCESS_TOKEN_TTL_SECONDS: must be shorter than REFRESH_TOKEN_TTL_SECONDS");
  }

  const anthropicApiKey = e.ANTHROPIC_API_KEY?.trim() ? e.ANTHROPIC_API_KEY.trim() : null;
  if (e.AI_PROVIDER === "anthropic" && anthropicApiKey === null) {
    problems.push("ANTHROPIC_API_KEY: required when AI_PROVIDER=anthropic");
  }

  if (production && e.DEVICE_CA_PROVIDER === "none") {
    problems.push(
      "DEVICE_CA_PROVIDER: no certificate authority for device mTLS is integrated yet " +
        "(owner decision, docs/OWNER-ACTIONS.md); 'none' is refused in production",
    );
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    serverSecret,
    serverSecretEphemeral,
    smsProvider: smsProvider as SmsProviderName,
    allowDevSms: !production && e.ALLOW_DEV_SMS === "1",
    dataStore: "memory",
    auth: {
      otpTtlMs: e.OTP_TTL_SECONDS * SECOND,
      otpMaxAttempts: e.OTP_MAX_ATTEMPTS,
      otpResendCooldownMs: e.OTP_RESEND_COOLDOWN_SECONDS * SECOND,
      otpMaxSendsPerPhonePerHour: e.OTP_MAX_SENDS_PER_PHONE_PER_HOUR,
      otpMaxSendsPerPhonePerDay: e.OTP_MAX_SENDS_PER_PHONE_PER_DAY,
      otpMaxSendsPerIpPerHour: e.OTP_MAX_SENDS_PER_IP_PER_HOUR,
      otpMaxVerifiesPerIpPerHour: e.OTP_MAX_VERIFIES_PER_IP_PER_HOUR,
      allowedCountryCodes: e.OTP_ALLOWED_COUNTRY_CODES.split(","),
      accessTokenTtlMs: e.ACCESS_TOKEN_TTL_SECONDS * SECOND,
      refreshTokenTtlMs: e.REFRESH_TOKEN_TTL_SECONDS * SECOND,
      sessionMaxAgeMs: e.SESSION_MAX_AGE_SECONDS * SECOND,
    },
    shareLinks: {
      defaultTtlMs: e.SHARE_LINK_DEFAULT_TTL_SECONDS * SECOND,
      maxTtlMs: e.SHARE_LINK_MAX_TTL_SECONDS * SECOND,
      maxActivePerReport: DEFAULT_SHARE_LINK_POLICY.maxActivePerReport,
    },
    ai: {
      provider: e.AI_PROVIDER,
      anthropicApiKey,
      model: e.AI_MODEL,
      effort: e.AI_EFFORT,
      timeoutMs: e.AI_TIMEOUT_SECONDS * SECOND,
      maxRequestsPerUserPerHour: e.AI_MAX_REQUESTS_PER_USER_PER_HOUR,
      kbDataDir: e.KB_DATA_DIR ?? null,
    },
    devices: {
      ...DEFAULT_DEVICE_POLICY,
      caProvider: e.DEVICE_CA_PROVIDER,
      alertNotifier: e.ALERT_NOTIFIER,
      telemetryRetentionMs: e.TELEMETRY_RETENTION_DAYS * DAY,
      telemetryMaxMessagesPerMinute: e.TELEMETRY_MAX_MESSAGES_PER_DEVICE_PER_MINUTE,
    },
  };
}
