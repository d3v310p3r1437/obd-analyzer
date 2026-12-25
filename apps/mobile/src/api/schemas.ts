// zod schemas for the backend responses the app reads (apps/backend/src/http/api.ts). Objects are not
// strict: fields the server adds later are dropped, fields the app needs are checked. Open-ended codes
// (alert type, device status) stay strings with a safe charset so a newer server does not break the app.

import { z } from "zod";

const epochMs = z.number().int().min(0).max(8_640_000_000_000_000);
const shortCode = z.string().regex(/^[a-z0-9_]{1,40}$/);
const id = z.string().min(1).max(64);

// --- auth (P2-07) ----------------------------------------------------------------------------------------

export const otpRequestResultSchema = z.object({
  retryAfterSeconds: z.number().int().min(0).max(86_400),
  expiresInSeconds: z.number().int().min(1).max(86_400),
});
export type OtpRequestResult = z.infer<typeof otpRequestResultSchema>;

/** Backend formats: `at_` / `rt_` + 43 base64url characters. */
export const ACCESS_TOKEN_RE = /^at_[A-Za-z0-9_-]{43}$/;
export const REFRESH_TOKEN_RE = /^rt_[A-Za-z0-9_-]{43}$/;

export const tokenPairSchema = z.object({
  sessionId: id,
  accessToken: z.string().regex(ACCESS_TOKEN_RE),
  accessTokenExpiresAt: epochMs,
  refreshToken: z.string().regex(REFRESH_TOKEN_RE),
  refreshTokenExpiresAt: epochMs,
});
export type TokenPair = z.infer<typeof tokenPairSchema>;

export const loginResultSchema = tokenPairSchema.extend({
  userId: id,
  isNewUser: z.boolean(),
  /** True when the server enrolled this session's step-up key (absent on older servers = false). */
  stepUpEnrolled: z.boolean().optional(),
});
export type LoginResult = z.infer<typeof loginResultSchema>;

// --- vehicles --------------------------------------------------------------------------------------------

export const vehicleSchema = z.object({
  id,
  version: z.number().int().min(1),
  name: z.string().max(200).nullable(),
  vinMasked: z.string().max(32).nullable(),
  make: z.string().max(80).nullable(),
  model: z.string().max(120).nullable(),
  year: z.number().int().nullable(),
});
export type RemoteVehicle = z.infer<typeof vehicleSchema>;
export const vehicleListSchema = z.array(vehicleSchema).max(1000);

// --- telematics devices (P3-06) ----------------------------------------------------------------------------

export const deviceSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  hardwareRev: z.string().max(64),
  firmwareVersion: z.string().max(64),
  /** `active` | `suspended` | `retired` today. */
  status: shortCode,
  vehicleId: id.nullable(),
  locationConsent: z.boolean(),
  claimedAt: epochMs,
  lastSeenAt: epochMs.nullable(),
  certificateExpiresAt: epochMs.nullable(),
});
export type Device = z.infer<typeof deviceSchema>;
export const deviceListSchema = z.array(deviceSchema).max(1000);

/** 1e-7 degrees, as the firmware sends them. */
export const positionSchema = z.object({
  latE7: z.number().int().min(-900_000_000).max(900_000_000),
  lonE7: z.number().int().min(-1_800_000_000).max(1_800_000_000),
});
export type Position = z.infer<typeof positionSchema>;

export const telemetrySchema = z.object({
  ts: epochMs,
  receivedAt: epochMs,
  /** DRIVING | STANDBY | SLEEP | LOW_BATT | CUTOFF today. */
  powerState: z.string().regex(/^[A-Z_]{1,20}$/),
  batteryMv: z.number().int().min(0).max(60_000),
  ignition: z.boolean(),
  location: positionSchema.nullable(),
  speedKmh: z.number().min(0).max(500).nullable(),
  dtcs: z.array(z.string().max(16)).max(64).nullable(),
  motion: z.boolean().nullable(),
  coolantC: z.number().min(-60).max(250).nullable(),
});
export type Telemetry = z.infer<typeof telemetrySchema>;
export const latestTelemetrySchema = z.object({ point: telemetrySchema.nullable() });

export const alertDetailsSchema = z.object({
  batteryMv: z.number().int().min(0).max(60_000).optional(),
  coolantC: z.number().min(-60).max(250).optional(),
  speedKmh: z.number().min(0).max(500).optional(),
  codes: z.array(z.string().max(16)).max(64).optional(),
  lastSeenAt: epochMs.optional(),
});
export type AlertDetails = z.infer<typeof alertDetailsSchema>;

export const alertSchema = z.object({
  id,
  /** battery_low | battery_cutoff | battery_disconnected | motion_while_parked | new_dtc | overheat | device_offline */
  type: shortCode,
  /** info | warning | critical today. */
  severity: shortCode,
  at: epochMs,
  createdAt: epochMs,
  details: alertDetailsSchema,
});
export type Alert = z.infer<typeof alertSchema>;
export const alertListSchema = z.array(alertSchema).max(500);

// --- remote commands (P4-01 command service, consumed by P4-05) -------------------------------------------

/** Unix ms from an ISO 8601 timestamp; rejects anything Date.parse cannot read. */
const isoTime = z
  .string()
  .max(40)
  .refine((s) => Number.isFinite(Date.parse(s)), "invalid timestamp")
  .transform((s) => Date.parse(s));

/**
 * One remote command as the server tracks it. `status` stays an open lower-case code so a newer server
 * does not break the app (unknown statuses count as still pending); `reason` is the device's or server's
 * deny/reject code (e.g. an interlock name such as `SPEED_UNKNOWN`), shown through a fixed text table.
 */
export const commandViewSchema = z.object({
  commandId: id,
  command: z.string().regex(/^[A-Z_]{1,32}$/),
  status: z.string().regex(/^[a-z_]{1,32}$/),
  reason: z.string().max(64).nullish(),
  channel: z.string().regex(/^[a-z0-9_]{1,16}$/),
  createdAt: isoTime,
  updatedAt: isoTime,
  expiresAt: isoTime,
  result: z.record(z.string(), z.unknown()).nullish(),
});
export type CommandView = z.infer<typeof commandViewSchema>;

export const commandListSchema = z.object({
  items: z.array(commandViewSchema).max(50),
  nextCursor: z.string().max(256).nullable(),
});
export type CommandList = z.infer<typeof commandListSchema>;

// --- server-checked step-up and SMS keys (proposal, docs/specs/device-provisioning.md §9) -------------------

export const stepUpChallengeSchema = z.object({
  challengeId: z.string().regex(/^[0-9a-f-]{36}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: epochMs,
});
export type StepUpChallenge = z.infer<typeof stepUpChallengeSchema>;

const kidSchema = z.string().regex(/^[0-9a-z]{1,8}$/);

export const smsKeyStatusSchema = z.object({
  enabled: z.boolean(),
  kid: kidSchema,
  epoch: z.number().int().min(1).max(0xffff_ffff),
});
export type SmsKeyStatus = z.infer<typeof smsKeyStatusSchema>;

export const smsKeyGrantSchema = z.object({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  kid: kidSchema,
  epoch: z.number().int().min(1).max(0xffff_ffff),
  /** K_user, 32 bytes in base64url. Secret: goes straight into the secure store, never into state or logs. */
  key: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  ctrFloor: z.number().int().min(0).max(0xffff_ffff),
  issuedAt: epochMs,
});
export type SmsKeyGrant = z.infer<typeof smsKeyGrantSchema>;

// --- telemetry history (P3-07) -------------------------------------------------------------------------------

/** `GET /v1/devices/:id/telemetry?from&to&limit&cursor`: ascending by time, cursor-paged. */
export const telemetryPageSchema = z.object({
  points: z.array(telemetrySchema).max(1000),
  nextCursor: z
    .string()
    .regex(/^\d{1,16}\.\d{1,16}$/)
    .nullable(),
});
export type TelemetryPage = z.infer<typeof telemetryPageSchema>;

// --- garage sync (P2-07 `/v1/sync`) ----------------------------------------------------------------------------

const version = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * One synced record. `kind` stays an open code (reports and service notes are synced too; the app reads
 * vehicles only today) and `data` is checked per kind by the reader.
 */
export const syncRecordSchema = z.object({
  kind: z.string().regex(/^[A-Za-z]{1,32}$/),
  id: uuid,
  version,
  createdAt: epochMs,
  updatedAt: epochMs,
  deleted: z.boolean(),
  data: z.unknown(),
});
export type SyncRecord = z.infer<typeof syncRecordSchema>;

/** Vehicle data in sync records: never the full VIN or its hash. */
export const syncVehicleDataSchema = z.object({
  name: z.string().max(200).nullable(),
  vinMasked: z.string().max(32).nullable(),
  make: z.string().max(80).nullable().optional(),
  model: z.string().max(120).nullable().optional(),
  year: z.number().int().nullable().optional(),
});
export type SyncVehicleData = z.infer<typeof syncVehicleDataSchema>;

export const pullResultSchema = z.object({
  changes: z.array(syncRecordSchema).max(1000),
  cursor: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  hasMore: z.boolean(),
});
export type PullResult = z.infer<typeof pullResultSchema>;

export const pushResultSchema = z.object({
  kind: z.string().regex(/^[A-Za-z]{1,32}$/),
  id: uuid,
  /** applied | unchanged | conflict | rejected today. */
  status: shortCode,
  version: version.optional(),
  reason: shortCode.optional(),
  current: syncRecordSchema.nullable().optional(),
});
export type PushResult = z.infer<typeof pushResultSchema>;
export const pushResponseSchema = z.object({ results: z.array(pushResultSchema).max(100) });

// --- sharing a device (docs/specs/access-control.md) -------------------------------------------------------

export const SHARE_ROLES = ["driver", "viewer", "guest"] as const;
export type ShareRole = (typeof SHARE_ROLES)[number];
const shareRole = z.enum(SHARE_ROLES);
const label = z.string().min(1).max(40).nullable();

export const grantViewSchema = z.object({
  grantId: id,
  role: shareRole,
  engineAllowed: z.boolean(),
  /** May see the car's position (owner's switch per share). */
  locationAllowed: z.boolean(),
  /** Waiting for the owner to approve who joined (engine-enabled invites): no key, no command yet. */
  pending: z.boolean(),
  label,
  createdAt: epochMs,
  expiresAt: epochMs.nullable(),
});
export type GrantView = z.infer<typeof grantViewSchema>;

export const inviteViewSchema = z.object({
  inviteId: id,
  role: shareRole,
  engineAllowed: z.boolean(),
  locationAllowed: z.boolean(),
  label,
  durationHours: z.number().int().min(1).max(8760).nullable(),
  createdAt: epochMs,
  expiresAt: epochMs,
});
export type InviteView = z.infer<typeof inviteViewSchema>;

/** The invite as created: the token comes back once and is never stored by the app. */
export const createdInviteSchema = inviteViewSchema.extend({
  token: z.string().regex(/^inv_[A-Za-z0-9_-]{43}$/),
});
export type CreatedInvite = z.infer<typeof createdInviteSchema>;

export const deviceAccessSchema = z.object({
  grants: z.array(grantViewSchema).max(50),
  invites: z.array(inviteViewSchema).max(50),
  maxShares: z.number().int().min(0).max(50),
});
export type DeviceAccess = z.infer<typeof deviceAccessSchema>;

export const sharedDeviceSchema = z.object({
  grantId: id,
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  role: shareRole,
  engineAllowed: z.boolean(),
  locationAllowed: z.boolean(),
  /** The owner has not approved yet (engine-enabled invite): no command until then. */
  pending: z.boolean(),
  commands: z.array(z.string().regex(/^[A-Z_]{1,32}$/)).max(16),
  createdAt: epochMs,
  expiresAt: epochMs.nullable(),
  vehicle: z
    .object({ make: z.string().nullable(), model: z.string().nullable(), year: z.number().int().nullable() })
    .nullable(),
});
export type SharedDevice = z.infer<typeof sharedDeviceSchema>;
export const sharedDeviceListSchema = z.array(sharedDeviceSchema).max(100);

/** One shared car for its remote screen (`GET /v1/access/shared/:id`): never a position. */
export const sharedDeviceDetailSchema = sharedDeviceSchema.extend({
  device: z.object({
    status: z.string().regex(/^[a-z_]{1,32}$/),
    locationConsent: z.boolean(),
    lastSeenAt: epochMs.nullable(),
  }),
  latest: z
    .object({ ts: epochMs, speedKmh: z.number().nullable(), motion: z.boolean().nullable() })
    .nullable(),
});
export type SharedDeviceDetail = z.infer<typeof sharedDeviceDetailSchema>;

// --- fleets and workshops (docs/specs/access-control.md §6) ------------------------------------------------

/** Who did something with the owner's car (`GET /v1/devices/:id/activity`): never an account id or phone. */
export const activityActorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("you") }),
  z.object({ kind: z.literal("share"), grantId: id, role: shareRole, label }),
  z.object({
    kind: z.literal("member"),
    orgId: id,
    orgName: z.string().min(1).max(80),
    role: z.string().regex(/^[a-z_]{1,32}$/),
    label,
  }),
  z.object({ kind: z.literal("system") }),
  z.object({ kind: z.literal("other") }),
]);
export type ActivityActor = z.infer<typeof activityActorSchema>;

export const activityEntrySchema = z.object({
  at: epochMs,
  source: z.enum(["command", "access", "fleet"]),
  event: z.string().regex(/^[a-z_]{1,40}$/),
  actor: activityActorSchema,
  command: z
    .string()
    .regex(/^[A-Z_]{1,32}$/)
    .optional(),
  status: z
    .string()
    .regex(/^[a-z_]{1,32}$/)
    .optional(),
  reason: z.string().max(64).optional(),
  shareRole: shareRole.optional(),
  orgName: z.string().min(1).max(80).optional(),
  detail: z.string().max(200).optional(),
});
export type ActivityEntry = z.infer<typeof activityEntrySchema>;
export const activityListSchema = z.array(activityEntrySchema).max(200);

export const ORG_KINDS = ["fleet", "workshop"] as const;
export type OrgKind = (typeof ORG_KINDS)[number];
export const ORG_ROLES = [
  "owner",
  "admin",
  "fleet_manager",
  "supervisor",
  "mechanic",
  "driver",
  "viewer",
] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
const orgRole = z.enum(ORG_ROLES);
const uuidString = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const orgName = z.string().min(1).max(80);
const deviceIdString = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const orgSummarySchema = z.object({
  orgId: uuidString,
  kind: z.enum(ORG_KINDS),
  name: orgName,
  memberId: uuidString,
  role: orgRole,
  createdAt: epochMs,
});
export type OrgSummary = z.infer<typeof orgSummarySchema>;
export const orgSummaryListSchema = z.array(orgSummarySchema).max(100);

export const orgDetailSchema = orgSummarySchema.extend({
  groups: z.array(z.object({ groupId: uuidString, name: orgName })).max(200),
  groupIds: z.array(uuidString).max(50),
  memberCount: z.number().int().min(0),
  deviceCount: z.number().int().min(0),
});
export type OrgDetail = z.infer<typeof orgDetailSchema>;

export const orgMemberSchema = z.object({
  memberId: uuidString,
  role: orgRole,
  groupIds: z.array(uuidString).max(50),
  label: label,
  createdAt: epochMs,
  you: z.boolean(),
});
export type OrgMember = z.infer<typeof orgMemberSchema>;
export const orgMemberListSchema = z.array(orgMemberSchema).max(500);

export const orgInviteSchema = z.object({
  inviteId: uuidString,
  role: orgRole,
  groupIds: z.array(uuidString).max(50),
  label: label,
  createdAt: epochMs,
  expiresAt: epochMs,
});
export type OrgInvite = z.infer<typeof orgInviteSchema>;
export const orgInviteListSchema = z.array(orgInviteSchema).max(500);
/** The invite as created: the token comes back once and is never stored by the app. */
export const createdOrgInviteSchema = orgInviteSchema.extend({
  token: z.string().regex(/^org_[A-Za-z0-9_-]{43}$/),
});
export type CreatedOrgInvite = z.infer<typeof createdOrgInviteSchema>;

export const orgGroupSchema = z.object({ groupId: uuidString, name: orgName });

/** One car of an organization as one member may see it; fields the role may not read are absent. */
export const orgDeviceSchema = z.object({
  linkId: uuidString,
  kind: z.enum(["fleet", "service"]),
  deviceId: deviceIdString,
  groupId: uuidString.nullable(),
  vehicle: z
    .object({ make: z.string().nullable(), model: z.string().nullable(), year: z.number().int().nullable() })
    .nullable(),
  status: z.string().regex(/^[a-z_]{1,32}$/),
  /** The car owner allows its position to be read (LOCATE). */
  locationConsent: z.boolean(),
  lastSeenAt: epochMs.nullable(),
  expiresAt: epochMs.nullable(),
  commands: z.array(z.string().regex(/^[A-Z_]{1,32}$/)).max(16),
  keySlot: z.boolean(),
  engineMemberIds: z.array(uuidString).max(500).optional(),
  latest: z
    .object({
      ts: epochMs,
      speedKmh: z.number().nullable(),
      motion: z.boolean().nullable(),
      ignition: z.boolean().optional(),
      batteryMv: z.number().optional(),
      coolantC: z.number().nullable().optional(),
      dtcs: z.array(z.string().max(16)).max(100).nullable().optional(),
      latE7: z.number().int().nullable().optional(),
      lonE7: z.number().int().nullable().optional(),
    })
    .nullable(),
});
export type OrgDevice = z.infer<typeof orgDeviceSchema>;
export const orgDeviceListSchema = z.array(orgDeviceSchema).max(1000);

/** A car owner's single-use code for one workshop: the token comes back once. */
export const createdServiceTokenSchema = z.object({
  tokenId: uuidString,
  token: z.string().regex(/^svc_[A-Za-z0-9_-]{43}$/),
  durationHours: z.number().int().min(1).max(8760),
  expiresAt: epochMs,
});
export type CreatedServiceToken = z.infer<typeof createdServiceTokenSchema>;

export const serviceAccessSchema = z.object({
  links: z
    .array(
      z.object({
        linkId: uuidString,
        orgId: uuidString,
        orgName: orgName,
        createdAt: epochMs,
        expiresAt: epochMs.nullable(),
      }),
    )
    .max(50),
  tokens: z
    .array(
      z.object({
        tokenId: uuidString,
        durationHours: z.number().int().min(1).max(8760),
        createdAt: epochMs,
        expiresAt: epochMs,
      }),
    )
    .max(100),
});
export type ServiceAccess = z.infer<typeof serviceAccessSchema>;

/** The car owner's view of the fleet their car is in (`GET /v1/devices/:id/orgs`). */
export const carKeyHolderSchema = z.object({
  memberId: uuidString,
  role: orgRole,
  label,
  commands: z.array(z.string().regex(/^[A-Z_]{1,32}$/)).max(16),
  engineAllowed: z.boolean(),
  engineEligible: z.boolean(),
  keySlot: z.boolean(),
});
export type CarKeyHolder = z.infer<typeof carKeyHolderSchema>;

export const carOrgSchema = z.object({
  linkId: uuidString,
  orgId: uuidString,
  orgName,
  groupId: uuidString.nullable(),
  groupName: orgName.nullable(),
  createdAt: epochMs,
  yourRole: orgRole.nullable(),
  keyHolders: z.array(carKeyHolderSchema).max(500),
});
export type CarOrg = z.infer<typeof carOrgSchema>;
export const carOrgListSchema = z.array(carOrgSchema).max(10);
