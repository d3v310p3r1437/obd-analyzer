import { bytesToHex, utf8Encode } from "@obda/core";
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
  /**
   * Login codes texted per hour and per day by the whole server (SMS cost cap, all numbers together). At 80 %
   * an alert line is logged once per window; past the cap requests get 429 until the window ends.
   */
  otpMaxSendsGlobalPerHour: number;
  otpMaxSendsGlobalPerDay: number;
  allowedCountryCodes: string[];
  accessTokenTtlMs: number;
  refreshTokenTtlMs: number;
  sessionMaxAgeMs: number;
}

/**
 * Server-checked step-up (auth/step-up-service.ts; proposal in docs/specs/device-provisioning.md §9). The
 * app enrolls a session key at sign-in and signs a short-lived, single-use challenge after biometric/PIN.
 */
export interface StepUpPolicy {
  /**
   * STEP_UP_REQUIRED=1 (default; production refuses 0): UNLOCK, ENGINE_START and ENGINE_STOP need a valid
   * step-up proof. Sharing a car and the destructive account actions need one whatever this says.
   */
  required: boolean;
  /** Lifetime of one challenge (≤ 60 s). */
  challengeTtlMs: number;
  /** Challenges per session per 10 minutes. */
  maxChallengesPer10Min: number;
}

/** Where the per-device SMS root key K_dev lives (command-protocol §2). `none` = SMS keys are off. */
export type SmsKeyVaultName = "none" | "local-dev";

/** SMS fallback key delivery (smskeys/sms-key-service.ts). Off unless SMS_KEY_VAULT is set. */
export interface SmsKeyPolicy {
  vault: SmsKeyVaultName;
  /** SMS_KEY_DEV_FILE: JSON `{ "<device id>": "<64 hex digits>" }`, local-dev only. */
  devFile: string | null;
  /** Deliveries per user and device per hour. */
  maxIssuesPerHour: number;
}

export interface ShareLinkPolicy {
  defaultTtlMs: number;
  maxTtlMs: number;
  maxActivePerReport: number;
}

/**
 * Sharing a device with other people (access/access-service.ts, docs/specs/access-control.md). Every value
 * here is a default the owner may change (docs/OWNER-ACTIONS.md "Хэрэглэгчийн эрх"); the comments name the
 * decision of the roles research each one answers.
 */
export interface AccessPolicy {
  /** Decision 1: which role model is on. Only "family" (one owner shares their car) is built. */
  model: "family";
  /**
   * Decision 9: shares per device (active grants + open invites). At most 6: the owner and 6 shares fill one
   * kid table message (1024 bytes); the device's 8 rows leave room for recently revoked keys.
   */
  maxSharesPerDevice: number;
  /** Decision 9: how long an invite can be accepted. Single use. */
  inviteTtlMs: number;
  /** Decision 9: a guest share always ends; this long unless the owner picks another length. */
  guestDefaultTtlMs: number;
  /** Decision 9: the longest guest share. */
  guestMaxTtlMs: number;
  /** Decision 9: the longest optional end date of a driver or viewer share (they may also have none). */
  grantMaxTtlMs: number;
  /**
   * Decision 3: remote engine start/stop for someone other than the owner only when the owner turns it on
   * for that person and car. Guests never. `false` turns it off for every share.
   */
  engineForShares: boolean;
  /** Decision 5: who ends a share at its end date. "server": the server revokes and syncs the kid table. */
  expiryEnforcement: "server";
  /** Decision 6: mechanics see a car only through a time-limited report share link (reports), no key. */
  mechanicAccess: "report_share_link";
  /** Decision 7: platform staff (super admin, support) have no access to a user's car or data. */
  staffAccess: "none";
  /** Decision 8: no custom roles yet; the fixed roles of access/roles.ts. */
  customRoles: false;
  /** Decision 10: SMS fallback keys (K_user) only for the owner, not for shares. */
  smsKeysForShares: false;
  /** Invites created per owner and device per hour. */
  maxInvitesPerHour: number;
  /** Invite accepts tried per user per hour (each wrong token counts). */
  maxAcceptsPerHour: number;
}

/**
 * Fleets and workshops (access/org-service.ts, docs/specs/access-control.md §6). Like AccessPolicy, every
 * value is a default the owner may change (docs/OWNER-ACTIONS.md "Хэрэглэгчийн эрх", organizations); the
 * comments name the decision each answers.
 */
export interface OrgPolicy {
  /** Organizations on. Off: every /v1/orgs route is a 404 and no member holds a key. */
  enabled: boolean;
  /**
   * Decision O1 (changed by the owner, SECURITY-REVIEW area 4): a fleet holds at most two keys on a car, one
   * per role class (commands without engine; engine start), shared by every member of that class. The server
   * still decides and audits every command per member; the two keys share the car's MAX_KEY_SLOTS (6) with
   * the owner's family shares. Members of a class whose key did not fit get `no_key_slot`.
   */
  keySlots: "per_role_class";
  /**
   * List views of a fleet show a car's live position only to drivers (their assigned cars); everyone else
   * reads it only through an audited LOCATE (owner's decision, SECURITY-REVIEW area 4).
   */
  listPosition: "drivers_only";
  /** Decision O2: owners and admins see every car, but hold a key only on cars of groups they joined. */
  adminKeys: "assigned_groups";
  /** Decision O3: engine start/stop for a fleet manager or driver only when the car's owner turns it on. */
  engineForMembers: boolean;
  /** Decision O4: a workshop sees a customer's car only through the owner's single-use code, for a time. */
  serviceDefaultTtlMs: number;
  serviceMaxTtlMs: number;
  /** How long the owner's service code can be redeemed. */
  serviceTokenTtlMs: number;
  /** Decision O5: a workshop never sees the car's position, and holds no key. */
  workshopLocation: false;
  /** Decision O6: anyone signed in may create an organization (no platform approval, no billing yet). */
  creation: "self_serve";
  maxOrgsPerUser: number;
  maxMembersPerOrg: number;
  maxGroupsPerOrg: number;
  maxDevicesPerOrg: number;
  maxServiceLinksPerDevice: number;
  /** Member invites: single use, this long. */
  inviteTtlMs: number;
  /** Member invites (per organization) and service codes (per car owner and car) per hour. */
  maxInvitesPerHour: number;
  /** Invite accepts and service code redemptions tried per user per hour. */
  maxAcceptsPerHour: number;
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

export type DeviceStoreName = "memory" | "postgres";
/** Storage of users, login codes, sessions, records and share links. */
export type DataStoreName = "memory" | "postgres";

export interface DatabaseConfig {
  /**
   * postgres:// URL, set when DATA_STORE or DEVICE_STORE is postgres (one pool serves both). Secret (may hold
   * a password): never logged, error messages name the variable only.
   */
  url: string | null;
  poolMax: number;
  /** Apply missing migrations (apps/backend/sql/) at startup. Default on, except in production. */
  migrateOnStart: boolean;
}

/** MQTT bridge from EMQX into telemetry ingest (docs/specs/device-provisioning.md §4). */
export interface MqttBridgeConfig {
  /** "none" (default): no broker connection at all. "mqtt": MQTT.js with the backend's client certificate. */
  mode: "none" | "mqtt";
  /** mqtts://host:port; mqtt:// only for a loopback broker outside production. */
  url: string | null;
  clientId: string;
  /** PEM file paths: broker CA, and the backend's own client certificate and key (mTLS). */
  caFile: string | null;
  certFile: string | null;
  keyFile: string | null;
  /** Messages ingested at once; more are dropped and counted. */
  maxInFlight: number;
}

/** Periodic jobs (src/jobs/). */
export interface JobsConfig {
  /** "interval": in this process (default outside tests). "none": no jobs (tests, extra instances). */
  scheduler: "none" | "interval";
  offlineSweepIntervalMs: number;
  retentionPurgeIntervalMs: number;
  bridgeStatsIntervalMs: number;
  /** Marks commands without ack/result past their deadline as expired. */
  commandExpiryIntervalMs: number;
}

/** "none": no key, every command answers 503. "local-dev": PEM key file, refused in production. */
export type CommandSignerName = "none" | "local-dev";

/** Rate-limit classes of the whitelisted commands (SECURITY.md §2 note 7, §3). */
export const COMMAND_CLASSES = ["read", "body", "engine_start", "engine_stop"] as const;
export type CommandClass = (typeof COMMAND_CLASSES)[number];

/** At most `limit` commands per fixed window of `windowMs`. */
export interface RateRule {
  limit: number;
  windowMs: number;
}

/** Remote commands (P4-01). Rate limits and retention are defaults until the owner decides. */
export interface CommandPolicy {
  signer: CommandSignerName;
  /** PEM file of the local-dev signer. A path, not a secret; the file content is. */
  signerKeyFile: string | null;
  /** Payload `expires_at - issued_at`: a command not acked by then expires. */
  ttlMs: number;
  /** After the ack, how long a result may take before the command expires (NO_RESULT). */
  resultTimeoutMs: number;
  /** Command records (which may hold a location) are deleted after this. The audit log is kept. */
  retentionMs: number;
  /** Per device, every command together (SECURITY.md §3: ≤ 6 per minute per kid). */
  deviceAny: RateRule[];
  /** Per device and command class. */
  deviceClass: Record<CommandClass, RateRule[]>;
  /** Per user over all their devices. */
  user: RateRule[];
  /** Device replies (ack + result) accepted per device per minute. */
  repliesPerDevicePerMinute: number;
  /** Kid table sync to the devices (command-protocol §9, proposal). */
  kidSync: KidSyncPolicy;
}

/** KID_SYNC (default off). On needs a signer with a key (COMMAND_SIGNER) and a broker connection. */
export interface KidSyncPolicy {
  enabled: boolean;
  /** A table the device has not confirmed is sent again when it is seen and this much time has passed. */
  resendIntervalMs: number;
  /** Payload `expires_at - issued_at` of a signed table (each resend is signed afresh). */
  ttlMs: number;
  /** Device acks (`admin_ack`) accepted per device per minute. */
  acksPerDevicePerMinute: number;
}

export const AI_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** StarLine cloud start path (src/remote-start/starline.ts). Off; cannot be turned on yet. */
export interface RemoteStartConfig {
  starline: { enabled: boolean; timeoutMs: number };
}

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
  /**
   * PILOT_MODE=1: the free-cloud pilot (docs/deploy/pilot-free-cloud.md). A development server with
   * safety rails: persistent stores, a fixed secret, verified TLS to the database, sign-in codes only in the
   * host's logs, and remote commands, SMS keys, kid sync and the MQTT bridge off.
   */
  pilot: boolean;
  /**
   * CORS_ALLOWED_ORIGINS: exact origins (https://app.example.mn) of a web/PWA build served from another
   * origin than this API. Empty (default): no CORS headers at all. Requests carry a bearer token, never
   * cookies, so no credentials are allowed.
   */
  corsAllowedOrigins: string[];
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
  /** Users, login codes, sessions and tokens, records, share links. The rate limiter is always in memory. */
  dataStore: DataStoreName;
  /** Storage of devices, telemetry, alerts and commands. postgres needs DATA_STORE=postgres too. */
  deviceStore: DeviceStoreName;
  database: DatabaseConfig;
  mqtt: MqttBridgeConfig;
  jobs: JobsConfig;
  auth: AuthPolicy;
  stepUp: StepUpPolicy;
  smsKeys: SmsKeyPolicy;
  shareLinks: ShareLinkPolicy;
  ai: AiConfig;
  remoteStart: RemoteStartConfig;
  devices: DevicePolicy;
  commands: CommandPolicy;
  access: AccessPolicy;
  orgs: OrgPolicy;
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
  otpMaxSendsGlobalPerHour: 200,
  otpMaxSendsGlobalPerDay: 1000,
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

export const DEFAULT_ORG_POLICY: OrgPolicy = {
  enabled: true,
  keySlots: "per_role_class",
  listPosition: "drivers_only",
  adminKeys: "assigned_groups",
  engineForMembers: true,
  serviceDefaultTtlMs: DAY,
  serviceMaxTtlMs: 7 * DAY,
  serviceTokenTtlMs: DAY,
  workshopLocation: false,
  creation: "self_serve",
  maxOrgsPerUser: 5,
  maxMembersPerOrg: 200,
  maxGroupsPerOrg: 100,
  maxDevicesPerOrg: 500,
  maxServiceLinksPerDevice: 3,
  /** Same as family invites (owner's decision, SECURITY-REVIEW area 4). */
  inviteTtlMs: DAY,
  maxInvitesPerHour: 30,
  maxAcceptsPerHour: 10,
};

export const DEFAULT_ACCESS_POLICY: AccessPolicy = {
  model: "family",
  maxSharesPerDevice: 5,
  inviteTtlMs: DAY,
  guestDefaultTtlMs: DAY,
  guestMaxTtlMs: 7 * DAY,
  grantMaxTtlMs: 365 * DAY,
  engineForShares: true,
  expiryEnforcement: "server",
  mechanicAccess: "report_share_link",
  staffAccess: "none",
  customRoles: false,
  smsKeysForShares: false,
  maxInvitesPerHour: 10,
  maxAcceptsPerHour: 10,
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

export const DEFAULT_COMMAND_POLICY: CommandPolicy = {
  signer: "none",
  signerKeyFile: null,
  ttlMs: 30 * SECOND,
  resultTimeoutMs: 2 * MINUTE,
  retentionMs: 90 * DAY,
  deviceAny: [{ limit: 6, windowMs: MINUTE }],
  // The first rule of each class follows the firmware's smallest gap per class (SECURITY.md §2 note 7:
  // STATUS/LOCATE 1 s, body 2 s, ENGINE_START 60 s) as a fixed window, so the device is not asked for what
  // it would refuse anyway (BUSY).
  deviceClass: {
    read: [
      { limit: 1, windowMs: SECOND },
      { limit: 6, windowMs: MINUTE },
    ],
    body: [
      { limit: 1, windowMs: 2 * SECOND },
      { limit: 4, windowMs: MINUTE },
    ],
    // SECURITY.md §2: two starts in a row, then a 30 minute wait; at most 3 (scheduled) starts a day.
    engine_start: [
      { limit: 1, windowMs: MINUTE },
      { limit: 2, windowMs: 30 * MINUTE },
      { limit: 3, windowMs: DAY },
    ],
    // Stopping is the safe direction (no gap on the device): only an abuse limit.
    engine_stop: [{ limit: 6, windowMs: 10 * MINUTE }],
  },
  user: [
    { limit: 20, windowMs: MINUTE },
    { limit: 200, windowMs: DAY },
  ],
  repliesPerDevicePerMinute: 60,
  kidSync: { enabled: false, resendIntervalMs: MINUTE, ttlMs: 5 * MINUTE, acksPerDevicePerMinute: 60 },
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
  DATA_STORE: z.enum(["memory", "postgres"], "must be memory or postgres").default("memory"),
  PILOT_MODE: z.enum(["0", "1"], "must be 0 or 1").default("0"),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  OTP_TTL_SECONDS: seconds(d.otpTtlMs, MINUTE, 15 * MINUTE),
  OTP_MAX_ATTEMPTS: count(d.otpMaxAttempts, 1, 10),
  OTP_RESEND_COOLDOWN_SECONDS: seconds(d.otpResendCooldownMs, 10 * SECOND, 10 * MINUTE),
  OTP_MAX_SENDS_PER_PHONE_PER_HOUR: count(d.otpMaxSendsPerPhonePerHour, 1, 20),
  OTP_MAX_SENDS_PER_PHONE_PER_DAY: count(d.otpMaxSendsPerPhonePerDay, 1, 50),
  OTP_MAX_SENDS_PER_IP_PER_HOUR: count(d.otpMaxSendsPerIpPerHour, 1, 10_000),
  OTP_MAX_VERIFIES_PER_IP_PER_HOUR: count(d.otpMaxVerifiesPerIpPerHour, 1, 10_000),
  OTP_MAX_SENDS_GLOBAL_PER_HOUR: count(d.otpMaxSendsGlobalPerHour, 1, 100_000),
  OTP_MAX_SENDS_GLOBAL_PER_DAY: count(d.otpMaxSendsGlobalPerDay, 1, 1_000_000),
  OTP_ALLOWED_COUNTRY_CODES: z
    .string()
    .regex(/^[1-9]\d{0,2}(,[1-9]\d{0,2})*$/, "comma-separated country calling codes, e.g. 976")
    .default(d.allowedCountryCodes.join(",")),
  ACCESS_TOKEN_TTL_SECONDS: seconds(d.accessTokenTtlMs, MINUTE, HOUR),
  REFRESH_TOKEN_TTL_SECONDS: seconds(d.refreshTokenTtlMs, HOUR, 180 * DAY),
  SESSION_MAX_AGE_SECONDS: seconds(d.sessionMaxAgeMs, DAY, 365 * DAY),
  STEP_UP_REQUIRED: z.enum(["0", "1"], "must be 0 or 1").default("1"),
  STEP_UP_CHALLENGE_TTL_SECONDS: seconds(60 * SECOND, 10 * SECOND, 60 * SECOND),
  SMS_KEY_VAULT: z
    .enum(["none", "local-dev"], "must be none or local-dev (no KMS is integrated yet)")
    .default("none"),
  SMS_KEY_DEV_FILE: z.string().min(1).optional(),
  SMS_KEY_MAX_ISSUES_PER_HOUR: count(5, 1, 50),
  SHARE_LINK_DEFAULT_TTL_SECONDS: seconds(DEFAULT_SHARE_LINK_POLICY.defaultTtlMs, HOUR, 30 * DAY),
  SHARE_LINK_MAX_TTL_SECONDS: seconds(DEFAULT_SHARE_LINK_POLICY.maxTtlMs, HOUR, 90 * DAY),
  // The owner and 6 shares are the most that fit in one kid table message (1024 bytes, command-protocol §9).
  ACCESS_MAX_SHARES_PER_DEVICE: count(DEFAULT_ACCESS_POLICY.maxSharesPerDevice, 0, 6),
  ACCESS_INVITE_TTL_SECONDS: seconds(DEFAULT_ACCESS_POLICY.inviteTtlMs, 10 * MINUTE, 7 * DAY),
  ACCESS_GUEST_DEFAULT_TTL_SECONDS: seconds(DEFAULT_ACCESS_POLICY.guestDefaultTtlMs, HOUR, 30 * DAY),
  ACCESS_GUEST_MAX_TTL_SECONDS: seconds(DEFAULT_ACCESS_POLICY.guestMaxTtlMs, HOUR, 30 * DAY),
  ACCESS_ENGINE_FOR_SHARES: z.enum(["0", "1"], "must be 0 or 1").default("1"),
  ORGS_ENABLED: z.enum(["0", "1"], "must be 0 or 1").default("1"),
  ORGS_ENGINE_FOR_MEMBERS: z.enum(["0", "1"], "must be 0 or 1").default("1"),
  ORGS_SERVICE_DEFAULT_TTL_SECONDS: seconds(DEFAULT_ORG_POLICY.serviceDefaultTtlMs, HOUR, 30 * DAY),
  ORGS_SERVICE_MAX_TTL_SECONDS: seconds(DEFAULT_ORG_POLICY.serviceMaxTtlMs, HOUR, 30 * DAY),
  ORGS_INVITE_TTL_SECONDS: seconds(DEFAULT_ORG_POLICY.inviteTtlMs, 10 * MINUTE, 7 * DAY),
  REMOTE_START_STARLINE: z.enum(["0", "1"], "must be 0 or 1").default("0"),
  STARLINE_TIMEOUT_SECONDS: seconds(15 * SECOND, 2 * SECOND, MINUTE),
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
  DEVICE_STORE: z.enum(["memory", "postgres"], "must be memory or postgres").default("memory"),
  DATABASE_URL: z.string().optional(),
  DATABASE_POOL_MAX: count(10, 1, 100),
  DB_MIGRATE_ON_START: z.enum(["0", "1"], "must be 0 or 1").optional(),
  MQTT_BRIDGE: z.enum(["none", "mqtt"], "must be none or mqtt").default("none"),
  MQTT_URL: z.string().optional(),
  MQTT_CLIENT_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "letters, digits, _ and -, at most 64")
    .optional(),
  MQTT_CA_FILE: z.string().min(1).optional(),
  MQTT_CERT_FILE: z.string().min(1).optional(),
  MQTT_KEY_FILE: z.string().min(1).optional(),
  MQTT_MAX_IN_FLIGHT: count(64, 1, 1000),
  SCHEDULER: z.enum(["none", "interval"], "must be none or interval").optional(),
  OFFLINE_SWEEP_INTERVAL_SECONDS: seconds(5 * MINUTE, MINUTE, HOUR),
  RETENTION_PURGE_INTERVAL_SECONDS: seconds(DAY, HOUR, 7 * DAY),
  COMMAND_SIGNER: z
    .enum(["none", "local-dev"], "must be none or local-dev (no KMS is integrated yet)")
    .default("none"),
  COMMAND_SIGNER_KEY_FILE: z.string().min(1).optional(),
  COMMAND_TTL_SECONDS: seconds(DEFAULT_COMMAND_POLICY.ttlMs, 10 * SECOND, 2 * MINUTE),
  COMMAND_RESULT_TIMEOUT_SECONDS: seconds(DEFAULT_COMMAND_POLICY.resultTimeoutMs, 30 * SECOND, 15 * MINUTE),
  COMMAND_RETENTION_DAYS: count(90, 1, 3650),
  COMMAND_EXPIRY_INTERVAL_SECONDS: seconds(15 * SECOND, 5 * SECOND, 5 * MINUTE),
  KID_SYNC: z.enum(["off", "on"], "must be off or on").default("off"),
  KID_SYNC_RESEND_SECONDS: seconds(MINUTE, 15 * SECOND, HOUR),
  KID_SYNC_TTL_SECONDS: seconds(5 * MINUTE, 30 * SECOND, HOUR),
});

const POSTGRES_PROTOCOLS: readonly string[] = ["postgres:", "postgresql:"];
const MQTT_PROTOCOLS: readonly string[] = ["mqtt:", "mqtts:"];

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Host of a URL without IPv6 brackets. */
const urlHost = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1");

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
 * a real SMS provider and persistent (PostgreSQL) data and device stores.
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

  if (production && e.DATA_STORE === "memory") {
    problems.push("DATA_STORE: the in-memory store loses all data on restart and is refused in production");
  }
  if (production && e.DEVICE_STORE === "memory") {
    problems.push(
      "DEVICE_STORE: the in-memory store loses device bindings, telemetry, commands and the command counter " +
        "on restart and is refused in production",
    );
  }
  if (e.SMS_KEY_VAULT === "local-dev") {
    if (production) {
      problems.push(
        "SMS_KEY_VAULT: local-dev reads device root keys from a file and is refused in production " +
          "(owner decision: KMS, docs/OWNER-ACTIONS.md)",
      );
    } else if (e.SMS_KEY_DEV_FILE === undefined) {
      problems.push("SMS_KEY_DEV_FILE: required when SMS_KEY_VAULT=local-dev");
    }
  } else if (e.SMS_KEY_DEV_FILE !== undefined) {
    problems.push("SMS_KEY_DEV_FILE: only used with SMS_KEY_VAULT=local-dev");
  }
  if (e.DEVICE_STORE === "postgres" && e.DATA_STORE !== "postgres") {
    problems.push("DEVICE_STORE: postgres needs DATA_STORE=postgres too (devices.user_id references users)");
  }

  if (e.SHARE_LINK_DEFAULT_TTL_SECONDS > e.SHARE_LINK_MAX_TTL_SECONDS) {
    problems.push("SHARE_LINK_DEFAULT_TTL_SECONDS: must not exceed SHARE_LINK_MAX_TTL_SECONDS");
  }
  if (e.ORGS_SERVICE_DEFAULT_TTL_SECONDS > e.ORGS_SERVICE_MAX_TTL_SECONDS) {
    problems.push("ORGS_SERVICE_DEFAULT_TTL_SECONDS: must not exceed ORGS_SERVICE_MAX_TTL_SECONDS");
  }
  if (e.ACCESS_GUEST_DEFAULT_TTL_SECONDS > e.ACCESS_GUEST_MAX_TTL_SECONDS) {
    problems.push("ACCESS_GUEST_DEFAULT_TTL_SECONDS: must not exceed ACCESS_GUEST_MAX_TTL_SECONDS");
  }
  if (e.OTP_MAX_SENDS_GLOBAL_PER_HOUR > e.OTP_MAX_SENDS_GLOBAL_PER_DAY) {
    problems.push("OTP_MAX_SENDS_GLOBAL_PER_HOUR: must not exceed OTP_MAX_SENDS_GLOBAL_PER_DAY");
  }
  // A stolen access token alone must not unlock or start a car (SECURITY.md §3).
  if (production && e.STEP_UP_REQUIRED !== "1") {
    problems.push(
      "STEP_UP_REQUIRED: production needs 1 (UNLOCK, ENGINE_START and ENGINE_STOP with a server-checked proof)",
    );
  }
  if (e.ACCESS_TOKEN_TTL_SECONDS >= e.REFRESH_TOKEN_TTL_SECONDS) {
    problems.push("ACCESS_TOKEN_TTL_SECONDS: must be shorter than REFRESH_TOKEN_TTL_SECONDS");
  }

  if (e.REMOTE_START_STARLINE === "1") {
    problems.push(
      "REMOTE_START_STARLINE: the StarLine API client is not written yet; its endpoints wait on " +
        "StarLine's developer documentation and the owner's developer key (docs/specs/remote-start-module.md)",
    );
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

  // --- remote command signer ---
  if (e.COMMAND_SIGNER === "local-dev") {
    if (production) {
      problems.push(
        "COMMAND_SIGNER: local-dev keeps the signing key in process memory and is refused in production " +
          "(SECURITY.md §4: KMS/HSM; owner decision, docs/OWNER-ACTIONS.md)",
      );
    } else if (e.COMMAND_SIGNER_KEY_FILE === undefined) {
      problems.push("COMMAND_SIGNER_KEY_FILE: required when COMMAND_SIGNER=local-dev");
    }
  } else if (e.COMMAND_SIGNER_KEY_FILE !== undefined) {
    problems.push("COMMAND_SIGNER_KEY_FILE: only used with COMMAND_SIGNER=local-dev");
  }

  // --- kid table sync (command-protocol §9) ---
  if (e.KID_SYNC === "on" && e.COMMAND_SIGNER === "none") {
    problems.push("KID_SYNC: on needs a signing key (COMMAND_SIGNER); the tables are signed like commands");
  }
  if (production && e.SMS_KEY_VAULT !== "none" && e.KID_SYNC !== "on") {
    // Without the kid table sync a delivered SMS key can never be revoked on the car (lost phone, SECURITY.md §4).
    problems.push(
      "SMS_KEY_VAULT: delivering SMS keys in production needs KID_SYNC=on, the only way a lost phone's key " +
        "is revoked on the device (SECURITY.md §4)",
    );
  }

  // --- PostgreSQL / TimescaleDB (DATA_STORE, DEVICE_STORE) ---
  const databaseUrl = e.DATABASE_URL?.trim() ? e.DATABASE_URL.trim() : null;
  const usesPostgres = e.DATA_STORE === "postgres" || e.DEVICE_STORE === "postgres";
  if (usesPostgres) {
    const url = databaseUrl === null ? null : parseUrl(databaseUrl);
    if (databaseUrl === null) {
      problems.push("DATABASE_URL: required when DATA_STORE or DEVICE_STORE is postgres");
    } else if (url === null || !POSTGRES_PROTOCOLS.includes(url.protocol)) {
      problems.push("DATABASE_URL: must be a postgres:// URL");
    } else if (
      (production || e.PILOT_MODE === "1") &&
      !isLoopbackHost(urlHost(url)) &&
      url.searchParams.get("sslmode") !== "verify-full"
    ) {
      problems.push(
        "DATABASE_URL: production and PILOT_MODE need sslmode=verify-full (TLS with a verified server " +
          "certificate) unless the database is on a loopback host",
      );
    }
  }

  // --- MQTT bridge ---
  const mqttUrl = e.MQTT_URL?.trim() ? e.MQTT_URL.trim() : null;
  if (e.MQTT_BRIDGE === "mqtt") {
    const url = mqttUrl === null ? null : parseUrl(mqttUrl);
    const tlsFiles = [e.MQTT_CA_FILE, e.MQTT_CERT_FILE, e.MQTT_KEY_FILE];
    if (mqttUrl === null) {
      problems.push("MQTT_URL: required when MQTT_BRIDGE=mqtt");
    } else if (url === null || !MQTT_PROTOCOLS.includes(url.protocol) || url.hostname === "") {
      problems.push("MQTT_URL: must be an mqtts://host:port URL");
    } else if (url.username !== "" || url.password !== "") {
      problems.push(
        "MQTT_URL: must not carry a user name or password (the broker authenticates by certificate)",
      );
    } else if (url.protocol === "mqtts:") {
      if (e.MQTT_CERT_FILE === undefined || e.MQTT_KEY_FILE === undefined) {
        problems.push("MQTT_CERT_FILE, MQTT_KEY_FILE: the backend's client certificate is required (mTLS)");
      }
      if (production && e.MQTT_CA_FILE === undefined) {
        problems.push("MQTT_CA_FILE: required in production (the broker's private CA)");
      }
    } else if (production) {
      problems.push(
        "MQTT_URL: production needs mqtts:// with MQTT_CA_FILE, MQTT_CERT_FILE and MQTT_KEY_FILE",
      );
    } else if (!isLoopbackHost(urlHost(url))) {
      problems.push("MQTT_URL: plain mqtt:// is allowed only for a loopback broker; use mqtts://");
    } else if (tlsFiles.some((f) => f !== undefined)) {
      problems.push("MQTT_URL: certificate files given but the URL is not mqtts://");
    }
  }

  // --- CORS (web/PWA on another origin) ---
  const corsAllowedOrigins: string[] = [];
  for (const origin of (e.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)) {
    const url = parseUrl(origin);
    const secure =
      url !== null &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && !production && isLoopbackHost(urlHost(url))));
    const plainHost = url !== null && /^([a-z0-9-]+\.)*[a-z0-9-]+$|^\[::1\]$/.test(url.hostname);
    if (url === null || !secure || !plainHost || url.origin !== origin) {
      problems.push(
        "CORS_ALLOWED_ORIGINS: comma-separated exact origins such as https://app.example.mn (https only, " +
          "http only for a loopback host outside production; no path, trailing slash or wildcard)",
      );
      break;
    }
    if (!corsAllowedOrigins.includes(origin)) corsAllowedOrigins.push(origin);
  }

  // --- PILOT_MODE: free-cloud pilot (docs/deploy/pilot-free-cloud.md) ---
  if (e.PILOT_MODE === "1") {
    const pilot = (message: string) => problems.push(`PILOT_MODE: ${message}`);
    if (e.NODE_ENV !== "development") {
      pilot("needs NODE_ENV=development (production refuses the dev SMS sender the pilot signs in with)");
    }
    if (e.SERVER_SECRET === undefined || e.SERVER_SECRET.length === 0) {
      pilot("needs SERVER_SECRET (a random one would end every session at each restart)");
    }
    if (e.DATA_STORE !== "postgres" || e.DEVICE_STORE !== "postgres") {
      pilot("needs DATA_STORE=postgres and DEVICE_STORE=postgres (the host's disk is not kept)");
    }
    if (smsProvider !== "console") {
      pilot("needs SMS_PROVIDER=console: sign-in codes appear only in the host's logs, read by the owner");
    }
    if (e.COMMAND_SIGNER !== "none") pilot("remote commands stay off (COMMAND_SIGNER=none)");
    if (e.STEP_UP_REQUIRED !== "1") pilot("needs STEP_UP_REQUIRED=1 (the pilot runs the production rules)");
    if (e.KID_SYNC !== "off") pilot("kid table sync stays off (KID_SYNC=off)");
    if (e.SMS_KEY_VAULT !== "none") pilot("SMS fallback keys stay off (SMS_KEY_VAULT=none)");
    if (e.MQTT_BRIDGE !== "none") {
      pilot(
        "MQTT_BRIDGE stays none: the bridge authenticates by client certificate, which EMQX Serverless lacks",
      );
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    env: e.NODE_ENV,
    pilot: e.PILOT_MODE === "1",
    corsAllowedOrigins,
    host: e.HOST,
    port: e.PORT,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    serverSecret,
    serverSecretEphemeral,
    smsProvider: smsProvider as SmsProviderName,
    allowDevSms: !production && e.ALLOW_DEV_SMS === "1",
    dataStore: e.DATA_STORE,
    deviceStore: e.DEVICE_STORE,
    database: {
      url: usesPostgres ? databaseUrl : null,
      poolMax: e.DATABASE_POOL_MAX,
      migrateOnStart: (e.DB_MIGRATE_ON_START ?? (production ? "0" : "1")) === "1",
    },
    mqtt: {
      mode: e.MQTT_BRIDGE,
      url: e.MQTT_BRIDGE === "mqtt" ? mqttUrl : null,
      clientId: e.MQTT_CLIENT_ID ?? `obda-backend-bridge-${bytesToHex(randomBytes(4))}`,
      caFile: e.MQTT_CA_FILE ?? null,
      certFile: e.MQTT_CERT_FILE ?? null,
      keyFile: e.MQTT_KEY_FILE ?? null,
      maxInFlight: e.MQTT_MAX_IN_FLIGHT,
    },
    jobs: {
      scheduler: e.SCHEDULER ?? (e.NODE_ENV === "test" ? "none" : "interval"),
      offlineSweepIntervalMs: e.OFFLINE_SWEEP_INTERVAL_SECONDS * SECOND,
      retentionPurgeIntervalMs: e.RETENTION_PURGE_INTERVAL_SECONDS * SECOND,
      bridgeStatsIntervalMs: 5 * MINUTE,
      commandExpiryIntervalMs: e.COMMAND_EXPIRY_INTERVAL_SECONDS * SECOND,
    },
    auth: {
      otpTtlMs: e.OTP_TTL_SECONDS * SECOND,
      otpMaxAttempts: e.OTP_MAX_ATTEMPTS,
      otpResendCooldownMs: e.OTP_RESEND_COOLDOWN_SECONDS * SECOND,
      otpMaxSendsPerPhonePerHour: e.OTP_MAX_SENDS_PER_PHONE_PER_HOUR,
      otpMaxSendsPerPhonePerDay: e.OTP_MAX_SENDS_PER_PHONE_PER_DAY,
      otpMaxSendsPerIpPerHour: e.OTP_MAX_SENDS_PER_IP_PER_HOUR,
      otpMaxVerifiesPerIpPerHour: e.OTP_MAX_VERIFIES_PER_IP_PER_HOUR,
      otpMaxSendsGlobalPerHour: e.OTP_MAX_SENDS_GLOBAL_PER_HOUR,
      otpMaxSendsGlobalPerDay: e.OTP_MAX_SENDS_GLOBAL_PER_DAY,
      allowedCountryCodes: e.OTP_ALLOWED_COUNTRY_CODES.split(","),
      accessTokenTtlMs: e.ACCESS_TOKEN_TTL_SECONDS * SECOND,
      refreshTokenTtlMs: e.REFRESH_TOKEN_TTL_SECONDS * SECOND,
      sessionMaxAgeMs: e.SESSION_MAX_AGE_SECONDS * SECOND,
    },
    stepUp: {
      required: e.STEP_UP_REQUIRED === "1",
      challengeTtlMs: e.STEP_UP_CHALLENGE_TTL_SECONDS * SECOND,
      maxChallengesPer10Min: 30,
    },
    smsKeys: {
      vault: e.SMS_KEY_VAULT,
      devFile: e.SMS_KEY_VAULT === "local-dev" ? (e.SMS_KEY_DEV_FILE ?? null) : null,
      maxIssuesPerHour: e.SMS_KEY_MAX_ISSUES_PER_HOUR,
    },
    shareLinks: {
      defaultTtlMs: e.SHARE_LINK_DEFAULT_TTL_SECONDS * SECOND,
      maxTtlMs: e.SHARE_LINK_MAX_TTL_SECONDS * SECOND,
      maxActivePerReport: DEFAULT_SHARE_LINK_POLICY.maxActivePerReport,
    },
    remoteStart: {
      starline: { enabled: e.REMOTE_START_STARLINE === "1", timeoutMs: e.STARLINE_TIMEOUT_SECONDS * SECOND },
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
    access: {
      ...DEFAULT_ACCESS_POLICY,
      maxSharesPerDevice: e.ACCESS_MAX_SHARES_PER_DEVICE,
      inviteTtlMs: e.ACCESS_INVITE_TTL_SECONDS * SECOND,
      guestDefaultTtlMs: e.ACCESS_GUEST_DEFAULT_TTL_SECONDS * SECOND,
      guestMaxTtlMs: e.ACCESS_GUEST_MAX_TTL_SECONDS * SECOND,
      engineForShares: e.ACCESS_ENGINE_FOR_SHARES === "1",
    },
    orgs: {
      ...DEFAULT_ORG_POLICY,
      enabled: e.ORGS_ENABLED === "1",
      engineForMembers: e.ORGS_ENGINE_FOR_MEMBERS === "1",
      serviceDefaultTtlMs: e.ORGS_SERVICE_DEFAULT_TTL_SECONDS * SECOND,
      serviceMaxTtlMs: e.ORGS_SERVICE_MAX_TTL_SECONDS * SECOND,
      inviteTtlMs: e.ORGS_INVITE_TTL_SECONDS * SECOND,
    },
    devices: {
      ...DEFAULT_DEVICE_POLICY,
      caProvider: e.DEVICE_CA_PROVIDER,
      alertNotifier: e.ALERT_NOTIFIER,
      telemetryRetentionMs: e.TELEMETRY_RETENTION_DAYS * DAY,
      telemetryMaxMessagesPerMinute: e.TELEMETRY_MAX_MESSAGES_PER_DEVICE_PER_MINUTE,
    },
    commands: {
      ...DEFAULT_COMMAND_POLICY,
      signer: e.COMMAND_SIGNER,
      signerKeyFile: e.COMMAND_SIGNER === "local-dev" ? (e.COMMAND_SIGNER_KEY_FILE ?? null) : null,
      ttlMs: e.COMMAND_TTL_SECONDS * SECOND,
      resultTimeoutMs: e.COMMAND_RESULT_TIMEOUT_SECONDS * SECOND,
      retentionMs: e.COMMAND_RETENTION_DAYS * DAY,
      kidSync: {
        ...DEFAULT_COMMAND_POLICY.kidSync,
        enabled: e.KID_SYNC === "on",
        resendIntervalMs: e.KID_SYNC_RESEND_SECONDS * SECOND,
        ttlMs: e.KID_SYNC_TTL_SECONDS * SECOND,
      },
    },
  };
}
