// Typed backend endpoints used by the app. Paths and bodies follow apps/backend/src/nest/controllers.ts.

import { type ApiClient, pathSegment } from "./http";
import {
  type CreatedInvite,
  type DeviceAccess,
  type ShareRole,
  type SharedDevice,
  type SharedDeviceDetail,
  createdInviteSchema,
  deviceAccessSchema,
  sharedDeviceListSchema,
  sharedDeviceDetailSchema,
  sharedDeviceSchema,
} from "./schemas";
import {
  type Alert,
  type CommandList,
  type CommandView,
  type Device,
  type LoginResult,
  type OtpRequestResult,
  type PullResult,
  type PushResult,
  type RemoteVehicle,
  type SmsKeyGrant,
  type SmsKeyStatus,
  type StepUpChallenge,
  type Telemetry,
  type TelemetryPage,
  type TokenPair,
  alertListSchema,
  commandListSchema,
  commandViewSchema,
  deviceListSchema,
  deviceSchema,
  latestTelemetrySchema,
  loginResultSchema,
  otpRequestResultSchema,
  pullResultSchema,
  pushResponseSchema,
  smsKeyGrantSchema,
  smsKeyStatusSchema,
  stepUpChallengeSchema,
  telemetryPageSchema,
  tokenPairSchema,
  vehicleListSchema,
  vehicleSchema,
} from "./schemas";

export interface CallOptions {
  signal?: AbortSignal;
}

/** Public auth endpoints (no session needed) plus logout, which takes the session's own access token. */
export interface AuthApi {
  requestOtp(phoneE164: string, o?: CallOptions): Promise<OtpRequestResult>;
  verifyOtp(
    input: { phoneE164: string; code: string; deviceName?: string; stepUpPublicKey?: string },
    o?: CallOptions,
  ): Promise<LoginResult>;
  refresh(refreshToken: string, o?: CallOptions): Promise<TokenPair>;
  logout(accessToken: string, o?: CallOptions): Promise<void>;
}

export interface ClaimInput {
  deviceId: string;
  claimCode: string;
  vehicleId: string;
  locationConsent: boolean;
}

/** Signed-in endpoints for T2 devices; the client adds the session's access token. */
export interface TelematicsApi {
  listVehicles(o?: CallOptions): Promise<RemoteVehicle[]>;
  createVehicle(input: { name: string }, o?: CallOptions): Promise<RemoteVehicle>;
  listDevices(o?: CallOptions): Promise<Device[]>;
  getDevice(deviceId: string, o?: CallOptions): Promise<Device>;
  claimDevice(input: ClaimInput, o?: CallOptions): Promise<Device>;
  updateDevice(
    deviceId: string,
    change: { vehicleId?: string; locationConsent?: boolean },
    o?: CallOptions,
  ): Promise<Device>;
  unbindDevice(deviceId: string, o?: CallOptions): Promise<void>;
  latestTelemetry(deviceId: string, o?: CallOptions): Promise<Telemetry | null>;
  /** One page of `[from, to)` (epoch ms), ascending; pass `nextCursor` back for the next page. */
  telemetryRange(deviceId: string, range: TelemetryRangeQuery, o?: CallOptions): Promise<TelemetryPage>;
  listAlerts(deviceId: string, limit: number, o?: CallOptions): Promise<Alert[]>;
}

export interface TelemetryRangeQuery {
  from: number;
  to: number;
  limit: number;
  cursor?: string;
}

const sig = (o?: CallOptions) => (o?.signal ? { signal: o.signal } : {});

export function createAuthApi(client: ApiClient): AuthApi {
  return {
    requestOtp: (phone, o) =>
      client.request({
        method: "POST",
        path: "/v1/auth/otp/request",
        body: { phone },
        schema: otpRequestResultSchema,
        ...sig(o),
      }),
    verifyOtp: (input, o) =>
      client.request({
        method: "POST",
        path: "/v1/auth/otp/verify",
        body: {
          phone: input.phoneE164,
          code: input.code,
          ...(input.deviceName !== undefined ? { deviceName: input.deviceName } : {}),
          ...(input.stepUpPublicKey !== undefined ? { stepUpPublicKey: input.stepUpPublicKey } : {}),
        },
        schema: loginResultSchema,
        ...sig(o),
      }),
    refresh: (refreshToken, o) =>
      client.request({
        method: "POST",
        path: "/v1/auth/refresh",
        body: { refreshToken },
        schema: tokenPairSchema,
        ...sig(o),
      }),
    logout: (accessToken, o) =>
      client.requestNoContent({ method: "POST", path: "/v1/auth/logout", auth: accessToken, ...sig(o) }),
  };
}

export function createTelematicsApi(client: ApiClient): TelematicsApi {
  const device = (deviceId: string) => `/v1/devices/${pathSegment(deviceId)}`;
  return {
    listVehicles: (o) =>
      client.request({
        method: "GET",
        path: "/v1/vehicles",
        auth: true,
        schema: vehicleListSchema,
        ...sig(o),
      }),
    createVehicle: (input, o) =>
      client.request({
        method: "POST",
        path: "/v1/vehicles",
        auth: true,
        body: { name: input.name },
        schema: vehicleSchema,
        ...sig(o),
      }),
    listDevices: (o) =>
      client.request({ method: "GET", path: "/v1/devices", auth: true, schema: deviceListSchema, ...sig(o) }),
    getDevice: (deviceId, o) =>
      client.request({ method: "GET", path: device(deviceId), auth: true, schema: deviceSchema, ...sig(o) }),
    claimDevice: (input, o) =>
      client.request({
        method: "POST",
        path: "/v1/devices/claim",
        auth: true,
        body: input,
        schema: deviceSchema,
        ...sig(o),
      }),
    updateDevice: (deviceId, change, o) =>
      client.request({
        method: "PATCH",
        path: device(deviceId),
        auth: true,
        body: change,
        schema: deviceSchema,
        ...sig(o),
      }),
    unbindDevice: (deviceId, o) =>
      client.requestNoContent({ method: "DELETE", path: device(deviceId), auth: true, ...sig(o) }),
    latestTelemetry: async (deviceId, o) =>
      (
        await client.request({
          method: "GET",
          path: `${device(deviceId)}/telemetry/latest`,
          auth: true,
          schema: latestTelemetrySchema,
          ...sig(o),
        })
      ).point,
    telemetryRange: (deviceId, range, o) =>
      client.request({
        method: "GET",
        path: `${device(deviceId)}/telemetry`,
        query: { from: range.from, to: range.to, limit: range.limit, cursor: range.cursor },
        auth: true,
        schema: telemetryPageSchema,
        ...sig(o),
      }),
    listAlerts: (deviceId, limit, o) =>
      client.request({
        method: "GET",
        path: `${device(deviceId)}/alerts`,
        query: { limit },
        auth: true,
        schema: alertListSchema,
        ...sig(o),
      }),
  };
}

/** Body of `POST /v1/devices/:deviceId/commands` (docs: COMMAND-API, apps/backend P4-01). */
export interface CommandRequestBody {
  command: string;
  params?: Record<string, string | number | boolean>;
  /** Only after a biometric/PIN step-up on this phone (UNLOCK, ENGINE_START, ENGINE_STOP). */
  confirm?: true;
  /** 16-64 characters [A-Za-z0-9_-]; the same key for a retry of the same tap. */
  idempotencyKey: string;
}

/** Remote commands for a claimed T2 device (P4-05); the client adds the session's access token. */
export interface CommandsApi {
  /** `stepUpProof`: server-checked step-up for UNLOCK/ENGINE_* (sent as a header when given). */
  sendCommand(
    deviceId: string,
    body: CommandRequestBody,
    o?: CallOptions & { stepUpProof?: string },
  ): Promise<CommandView>;
  getCommand(deviceId: string, commandId: string, o?: CallOptions): Promise<CommandView>;
  listCommands(deviceId: string, limit: number, o?: CallOptions): Promise<CommandList>;
}

export function createCommandsApi(client: ApiClient): CommandsApi {
  const commands = (deviceId: string) => `/v1/devices/${pathSegment(deviceId)}/commands`;
  return {
    sendCommand: (deviceId, body, o) =>
      client.request({
        method: "POST",
        path: commands(deviceId),
        auth: true,
        body,
        schema: commandViewSchema,
        ...sig(o),
        ...(o?.stepUpProof !== undefined ? { stepUpProof: o.stepUpProof } : {}),
      }),
    getCommand: (deviceId, commandId, o) =>
      client.request({
        method: "GET",
        path: `${commands(deviceId)}/${pathSegment(commandId)}`,
        auth: true,
        schema: commandViewSchema,
        ...sig(o),
      }),
    listCommands: (deviceId, limit, o) =>
      client.request({
        method: "GET",
        path: commands(deviceId),
        query: { limit },
        auth: true,
        schema: commandListSchema,
        ...sig(o),
      }),
  };
}

/** Server-checked step-up: a single-use challenge for one purpose (`cmd:<device>:<COMMAND>`, `smskey:<device>`). */
export interface StepUpApi {
  challenge(purpose: string, o?: CallOptions): Promise<StepUpChallenge>;
}

export function createStepUpApi(client: ApiClient): StepUpApi {
  return {
    challenge: (purpose, o) =>
      client.request({
        method: "POST",
        path: "/v1/auth/step-up/challenge",
        auth: true,
        body: { purpose },
        schema: stepUpChallengeSchema,
        ...sig(o),
      }),
  };
}

/** SMS fallback key (K_user) of one device: status without the key, and delivery with a step-up proof. */
export interface SmsKeyApi {
  status(deviceId: string, o?: CallOptions): Promise<SmsKeyStatus>;
  issue(deviceId: string, stepUpProof: string, o?: CallOptions): Promise<SmsKeyGrant>;
}

export function createSmsKeyApi(client: ApiClient): SmsKeyApi {
  const path = (deviceId: string) => `/v1/devices/${pathSegment(deviceId)}/sms-key`;
  return {
    status: (deviceId, o) =>
      client.request({
        method: "GET",
        path: path(deviceId),
        auth: true,
        schema: smsKeyStatusSchema,
        ...sig(o),
      }),
    issue: (deviceId, stepUpProof, o) =>
      client.request({
        method: "POST",
        path: path(deviceId),
        auth: true,
        stepUpProof,
        schema: smsKeyGrantSchema,
        ...sig(o),
      }),
  };
}

/** One change in `POST /v1/sync/push` (apps/backend/src/sync/sync-service.ts). Vehicles only from the app today. */
export interface PushChangeBody {
  kind: "vehicle";
  id: string;
  /** The server version this copy is based on; null for a vehicle made on this phone. */
  baseVersion: number | null;
  deleted: boolean;
  /** Vehicle fields: an absent field keeps the server's value, null clears it. Absent when deleted. */
  data?: { name?: string | null; vin?: string | null };
}

/** Offline-first sync of the signed-in user's garage (`/v1/sync/pull`, `/v1/sync/push`). */
export interface SyncApi {
  pull(cursor: string, limit: number, o?: CallOptions): Promise<PullResult>;
  push(changes: PushChangeBody[], o?: CallOptions): Promise<PushResult[]>;
}

export function createSyncApi(client: ApiClient): SyncApi {
  return {
    pull: (cursor, limit, o) =>
      client.request({
        method: "GET",
        path: "/v1/sync/pull",
        query: { cursor, limit },
        auth: true,
        schema: pullResultSchema,
        ...sig(o),
      }),
    push: async (changes, o) =>
      (
        await client.request({
          method: "POST",
          path: "/v1/sync/push",
          auth: true,
          body: { changes },
          schema: pushResponseSchema,
          ...sig(o),
        })
      ).results,
  };
}

/** Sharing a device (docs/specs/access-control.md): the owner's side and the invitee's side. */
export interface AccessApi {
  listForDevice(deviceId: string, o?: CallOptions): Promise<DeviceAccess>;
  createInvite(
    deviceId: string,
    body: { role: ShareRole; engineAllowed?: boolean; durationHours?: number; label?: string },
    o?: CallOptions & { stepUpProof?: string },
  ): Promise<CreatedInvite>;
  cancelInvite(deviceId: string, inviteId: string, o?: CallOptions): Promise<void>;
  /** The owner revokes a share, or the person it was shared with leaves it. */
  endGrant(deviceId: string, grantId: string, o?: CallOptions): Promise<void>;
  accept(token: string, o?: CallOptions): Promise<SharedDevice>;
  listShared(o?: CallOptions): Promise<SharedDevice[]>;
  /** One car shared with the caller, for its remote screen. */
  sharedDetail(deviceId: string, o?: CallOptions): Promise<SharedDeviceDetail>;
}

export function createAccessApi(client: ApiClient): AccessApi {
  const access = (deviceId: string) => `/v1/devices/${pathSegment(deviceId)}/access`;
  return {
    listForDevice: (deviceId, o) =>
      client.request({
        method: "GET",
        path: access(deviceId),
        auth: true,
        schema: deviceAccessSchema,
        ...sig(o),
      }),
    createInvite: (deviceId, body, o) =>
      client.request({
        method: "POST",
        path: `${access(deviceId)}/invites`,
        auth: true,
        body,
        schema: createdInviteSchema,
        ...sig(o),
        ...(o?.stepUpProof !== undefined ? { stepUpProof: o.stepUpProof } : {}),
      }),
    cancelInvite: (deviceId, inviteId, o) =>
      client.requestNoContent({
        method: "DELETE",
        path: `${access(deviceId)}/invites/${pathSegment(inviteId)}`,
        auth: true,
        ...sig(o),
      }),
    endGrant: (deviceId, grantId, o) =>
      client.requestNoContent({
        method: "DELETE",
        path: `${access(deviceId)}/grants/${pathSegment(grantId)}`,
        auth: true,
        ...sig(o),
      }),
    accept: (token, o) =>
      client.request({
        method: "POST",
        path: "/v1/access/accept",
        auth: true,
        body: { token },
        schema: sharedDeviceSchema,
        ...sig(o),
      }),
    listShared: (o) =>
      client.request({
        method: "GET",
        path: "/v1/access/shared",
        auth: true,
        schema: sharedDeviceListSchema,
        ...sig(o),
      }),
    sharedDetail: (deviceId, o) =>
      client.request({
        method: "GET",
        path: `/v1/access/shared/${pathSegment(deviceId)}`,
        auth: true,
        schema: sharedDeviceDetailSchema,
        ...sig(o),
      }),
  };
}
