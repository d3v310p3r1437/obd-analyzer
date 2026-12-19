// Typed backend endpoints used by the app. Paths and bodies follow apps/backend/src/nest/controllers.ts.

import { type ApiClient, pathSegment } from "./http";
import {
  type Alert,
  type CommandList,
  type CommandView,
  type Device,
  type LoginResult,
  type OtpRequestResult,
  type RemoteVehicle,
  type SmsKeyGrant,
  type SmsKeyStatus,
  type StepUpChallenge,
  type Telemetry,
  type TokenPair,
  alertListSchema,
  commandListSchema,
  commandViewSchema,
  deviceListSchema,
  deviceSchema,
  latestTelemetrySchema,
  loginResultSchema,
  otpRequestResultSchema,
  smsKeyGrantSchema,
  smsKeyStatusSchema,
  stepUpChallengeSchema,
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
  listAlerts(deviceId: string, limit: number, o?: CallOptions): Promise<Alert[]>;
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
