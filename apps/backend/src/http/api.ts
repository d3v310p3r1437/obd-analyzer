import type { DtcLookup } from "@obda/dtc-kb";
import { type Diagnosis, diagnosisRequestSchema } from "@obda/diag-ai";
import { stepUpCommandPurpose, stepUpSharePurpose } from "@obda/protocol";
import { z } from "zod";
import {
  type DeviceAccessView,
  type InviteView,
  type SharedDeviceDetailView,
  type SharedDeviceView,
  acceptInviteSchema,
  createInviteSchema,
} from "../access/access-service.js";
import { kbLookupParamsSchema } from "../ai/ai-service.js";
import { type AlertView, alertListQuerySchema } from "../alerts/alert-service.js";
import type { AppServices } from "../app.js";
import type { OtpRequestResult } from "../auth/otp-service.js";
import type { CommandPage, CommandView } from "../commands/command-service.js";
import {
  CONFIRM_REQUIRED,
  commandListQuerySchema,
  createCommandSchema,
  isCommandCode,
} from "../commands/schema.js";
import {
  type StepUpChallengeView,
  stepUpChallengeRequestSchema,
  stepUpPublicKeySchema,
} from "../auth/step-up-service.js";
import type { SmsKeyGrantView, SmsKeyStatusView } from "../smskeys/sms-key-service.js";
import type { AuthContext, SessionView, TokenPair } from "../auth/session-service.js";
import { type DeviceView, claimDeviceSchema, updateDeviceSchema } from "../devices/device-service.js";
import type { DataExport } from "../privacy/privacy-service.js";
import {
  type TelemetryPage,
  type TelemetryView,
  telemetryRangeQuerySchema,
} from "../telemetry/telemetry-service.js";
import {
  type ReportSummaryView,
  type ReportView,
  type SharedReportView,
  type ShareLinkView,
  createReportSchema,
  createShareLinkSchema,
} from "../reports/report-service.js";
import { resolveClientIp } from "../shared/client-ip.js";
import { badRequest, notFound } from "../shared/errors.js";
import { uuidSchema } from "../shared/schemas.js";
import {
  type PullResult,
  type PushResult,
  pullQuerySchema,
  pushRequestSchema,
} from "../sync/sync-service.js";
import {
  type VehicleView,
  createVehicleSchema,
  matchVehicleSchema,
  updateVehicleSchema,
} from "../vehicles/vehicle-service.js";
import { type HttpRequestLike, bearerToken, headerValue, parseInput } from "./http-core.js";

export const otpRequestSchema = z.strictObject({ phone: z.string().min(1).max(32) });
export const otpVerifySchema = z.strictObject({
  phone: z.string().min(1).max(32),
  code: z.string().regex(/^\d{6}$/, "6 digits"),
  deviceName: z.string().trim().min(1).max(80).optional(),
  /** P-256 public key the app made for this session (server-checked step-up; device-provisioning §9). */
  stepUpPublicKey: stepUpPublicKeySchema.optional(),
});
export const refreshSchema = z.strictObject({ refreshToken: z.string().min(1).max(128) });
export const deleteAccountSchema = z.strictObject({ confirm: z.literal("DELETE") });
export const reportListQuerySchema = z.strictObject({ vehicleId: uuidSchema.optional() });
export const deleteVehicleQuerySchema = z.strictObject({
  version: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});
const shareTokenSchema = z.string().min(1).max(128);

export interface LoginResult extends TokenPair {
  userId: string;
  isNewUser: boolean;
  /** True when the request carried a step-up key and it was enrolled for this session. */
  stepUpEnrolled: boolean;
}

export interface MeView {
  id: string;
  phoneMasked: string;
  createdAt: number;
}

/**
 * The HTTP API as plain methods: every request body, path parameter and query is validated here with
 * zod, then handed to a service together with the authenticated user id. Methods that take an
 * `AuthContext` are reachable only after the auth guard; the three public ones (OTP request/verify and
 * the share-link view) plus token refresh take no auth because their input is the credential.
 */
export class Api {
  constructor(private readonly s: AppServices) {}

  // --- auth (public) ---------------------------------------------------------------------------------

  async requestOtp(body: unknown, ip: string): Promise<OtpRequestResult> {
    const input = parseInput(otpRequestSchema, body);
    return this.s.otp.requestCode({ phone: input.phone, ip });
  }

  async verifyOtp(body: unknown, ip: string): Promise<LoginResult> {
    const input = parseInput(otpVerifySchema, body);
    const user = await this.s.otp.verifyCode({ phone: input.phone, code: input.code, ip });
    const tokens = await this.s.sessions.issue(user.userId, input.deviceName ?? null);
    // Enrolled only here, together with the OTP that was just texted: a stolen token cannot enroll a key.
    if (input.stepUpPublicKey !== undefined) {
      await this.s.stepUp.enroll(user.userId, tokens.sessionId, input.stepUpPublicKey);
    }
    return {
      userId: user.userId,
      isNewUser: user.isNewUser,
      stepUpEnrolled: input.stepUpPublicKey !== undefined,
      ...tokens,
    };
  }

  /** Public: the refresh token is the credential (the access token has usually expired by then). */
  async refresh(body: unknown): Promise<TokenPair> {
    const input = parseInput(refreshSchema, body);
    return this.s.sessions.refresh(input.refreshToken);
  }

  /** Used by the guard: verifies `Authorization: Bearer <access token>`. */
  async authenticate(authorization: string | undefined): Promise<AuthContext> {
    return this.s.sessions.authenticate(bearerToken(authorization));
  }

  /** Client address for per-IP limits (X-Forwarded-For only behind configured trusted proxies). */
  clientIp(req: HttpRequestLike): string {
    return resolveClientIp(
      req.socket?.remoteAddress,
      headerValue(req.headers["x-forwarded-for"]),
      this.s.config.trustProxyHops,
    );
  }

  // --- sessions -------------------------------------------------------------------------------------

  async logout(auth: AuthContext): Promise<void> {
    await this.s.sessions.logout(auth.sessionId);
  }

  async logoutAll(auth: AuthContext): Promise<void> {
    await this.s.sessions.logoutAll(auth.userId);
  }

  async listSessions(auth: AuthContext): Promise<SessionView[]> {
    return this.s.sessions.list(auth.userId);
  }

  /** Server-checked step-up: a single-use challenge (≤ 60 s) for one purpose, to sign after biometric/PIN. */
  async stepUpChallenge(auth: AuthContext, body: unknown): Promise<StepUpChallengeView> {
    const { purpose } = parseInput(stepUpChallengeRequestSchema, body);
    return this.s.stepUp.challenge(auth, purpose);
  }

  // --- account and privacy ----------------------------------------------------------------------------

  async me(auth: AuthContext): Promise<MeView> {
    const user = await this.s.repos.users.get(auth.userId);
    if (!user) throw notFound();
    return { id: user.id, phoneMasked: user.phoneMasked, createdAt: user.createdAt };
  }

  async exportData(auth: AuthContext): Promise<DataExport> {
    return this.s.privacy.exportData(auth.userId);
  }

  async deleteAccount(auth: AuthContext, body: unknown): Promise<void> {
    parseInput(deleteAccountSchema, body);
    await this.s.privacy.deleteAccount(auth.userId);
  }

  // --- vehicles -------------------------------------------------------------------------------------

  async listVehicles(auth: AuthContext): Promise<VehicleView[]> {
    return this.s.vehicles.list(auth.userId);
  }

  async getVehicle(auth: AuthContext, id: string): Promise<VehicleView> {
    return this.s.vehicles.get(auth.userId, this.id(id));
  }

  async createVehicle(auth: AuthContext, body: unknown): Promise<VehicleView> {
    return this.s.vehicles.create(auth.userId, parseInput(createVehicleSchema, body));
  }

  async updateVehicle(auth: AuthContext, id: string, body: unknown): Promise<VehicleView> {
    return this.s.vehicles.update(auth.userId, this.id(id), parseInput(updateVehicleSchema, body));
  }

  async deleteVehicle(auth: AuthContext, id: string, query: unknown): Promise<void> {
    const { version } = parseInput(deleteVehicleQuerySchema, query ?? {});
    await this.s.vehicles.delete(auth.userId, this.id(id), version);
  }

  async matchVehicle(auth: AuthContext, body: unknown): Promise<VehicleView> {
    return this.s.vehicles.match(auth.userId, parseInput(matchVehicleSchema, body).vin);
  }

  // --- reports --------------------------------------------------------------------------------------

  async listReports(auth: AuthContext, query: unknown): Promise<ReportSummaryView[]> {
    const { vehicleId } = parseInput(reportListQuerySchema, query ?? {});
    return this.s.reports.list(auth.userId, vehicleId === undefined ? {} : { vehicleId });
  }

  async getReport(auth: AuthContext, id: string): Promise<ReportView> {
    return this.s.reports.get(auth.userId, this.id(id));
  }

  async createReport(auth: AuthContext, body: unknown): Promise<ReportSummaryView> {
    return this.s.reports.create(auth.userId, parseInput(createReportSchema, body));
  }

  async deleteReport(auth: AuthContext, id: string): Promise<void> {
    await this.s.reports.delete(auth.userId, this.id(id));
  }

  async createShareLink(
    auth: AuthContext,
    reportId: string,
    body: unknown,
  ): Promise<ShareLinkView & { token: string }> {
    return this.s.reports.createShareLink(
      auth.userId,
      this.id(reportId),
      parseInput(createShareLinkSchema, body ?? {}),
    );
  }

  async listShareLinks(auth: AuthContext, reportId: string): Promise<ShareLinkView[]> {
    return this.s.reports.listShareLinks(auth.userId, this.id(reportId));
  }

  async revokeShareLink(auth: AuthContext, reportId: string, linkId: string): Promise<void> {
    await this.s.reports.revokeShareLink(auth.userId, this.id(reportId), this.id(linkId));
  }

  /** Public: read-only, VIN-masked view behind a share link. */
  async viewShared(token: string): Promise<SharedReportView> {
    const parsed = shareTokenSchema.safeParse(token);
    if (!parsed.success) throw notFound();
    return this.s.reports.getShared(parsed.data);
  }

  // --- sync -----------------------------------------------------------------------------------------

  async pull(auth: AuthContext, query: unknown): Promise<PullResult> {
    return this.s.sync.pull(auth.userId, parseInput(pullQuerySchema, query ?? {}));
  }

  async push(auth: AuthContext, body: unknown): Promise<{ results: PushResult[] }> {
    return this.s.sync.push(auth.userId, parseInput(pushRequestSchema, body).changes);
  }

  // --- AI assistant and knowledge base -------------------------------------------------------------------

  /** PLAN §6.4: DTCs, freeze frame, live data, vehicle (no VIN) and symptoms in; a checked diagnosis out. */
  async diagnose(auth: AuthContext, body: unknown): Promise<Diagnosis> {
    return this.s.ai.diagnose(auth.userId, parseInput(diagnosisRequestSchema, body));
  }

  lookupDtc(_auth: AuthContext, code: string, query: unknown): DtcLookup {
    const q = query !== null && typeof query === "object" ? query : {};
    return this.s.ai.lookup(parseInput(kbLookupParamsSchema, { ...q, code }));
  }

  // --- telematics devices (P3-06) ------------------------------------------------------------------------
  // Every call is scoped to the caller: a device they do not own is a 404, whether or not it exists.

  async listDevices(auth: AuthContext): Promise<DeviceView[]> {
    return this.s.devices.list(auth.userId);
  }

  async getDevice(auth: AuthContext, deviceId: string): Promise<DeviceView> {
    return this.s.devices.get(auth.userId, deviceId);
  }

  /** Binds a device to one of the caller's vehicles with the code printed on the device. */
  async claimDevice(auth: AuthContext, body: unknown): Promise<DeviceView> {
    return this.s.devices.claim(auth.userId, parseInput(claimDeviceSchema, body));
  }

  async updateDevice(auth: AuthContext, deviceId: string, body: unknown): Promise<DeviceView> {
    return this.s.devices.update(auth.userId, deviceId, parseInput(updateDeviceSchema, body));
  }

  /** Unbinds the device; its telemetry and alerts of this ownership are deleted. */
  async unbindDevice(auth: AuthContext, deviceId: string): Promise<void> {
    await this.s.devices.unbind(auth.userId, deviceId);
  }

  async latestTelemetry(auth: AuthContext, deviceId: string): Promise<{ point: TelemetryView | null }> {
    const binding = await this.s.devices.requireBinding(auth.userId, deviceId);
    return { point: await this.s.telemetry.latest(binding.deviceId, binding.bindingId) };
  }

  async telemetryRange(auth: AuthContext, deviceId: string, query: unknown): Promise<TelemetryPage> {
    const input = parseInput(telemetryRangeQuerySchema, query ?? {});
    const binding = await this.s.devices.requireBinding(auth.userId, deviceId);
    return this.s.telemetry.range(binding.deviceId, binding.bindingId, input);
  }

  async listAlerts(auth: AuthContext, deviceId: string, query: unknown): Promise<AlertView[]> {
    const { limit } = parseInput(alertListQuerySchema, query ?? {});
    const binding = await this.s.devices.requireBinding(auth.userId, deviceId);
    return this.s.alerts.list(binding.deviceId, binding.bindingId, limit);
  }

  // --- remote commands (P4-01) ---------------------------------------------------------------------------
  // Contract: docs/specs/command-protocol.md "Санал: REST API (P4-01)". Scoped to the caller like devices.

  /** `stepUpProof` = the `X-Obda-Step-Up` header (`<challengeId>.<signature>`), if any. */
  async createCommand(
    auth: AuthContext,
    deviceId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<CommandView> {
    const input = parseInput(createCommandSchema, body);
    await this.requireCommandStepUp(auth, deviceId, input.command, stepUpProof);
    return this.s.commands.create(auth, deviceId, input);
  }

  /**
   * The one step-up hook of the command route, kept outside the command service: with STEP_UP_REQUIRED=1
   * the commands that need `confirm: true` (UNLOCK, ENGINE_START, ENGINE_STOP) also need a server-checked
   * proof made for exactly this device and command. Default (0): the app's `confirm` is trusted as before.
   */
  private async requireCommandStepUp(
    auth: AuthContext,
    deviceId: string,
    command: string,
    stepUpProof: string | undefined,
  ): Promise<void> {
    if (!this.s.stepUp.requiredForCommands) return;
    if (!isCommandCode(command) || !CONFIRM_REQUIRED.has(command)) return;
    await this.s.stepUp.require(auth, stepUpProof, stepUpCommandPurpose(deviceId, command));
  }

  // --- SMS fallback key (proposal, device-provisioning §9) -------------------------------------------------

  async smsKeyStatus(auth: AuthContext, deviceId: string): Promise<SmsKeyStatusView> {
    return this.s.smsKeys.status(auth.userId, deviceId);
  }

  /** K_user for the caller on this device; needs `X-Obda-Step-Up` made for `smskey:<deviceId>`. */
  async issueSmsKey(auth: AuthContext, deviceId: string, stepUpProof?: string): Promise<SmsKeyGrantView> {
    return this.s.smsKeys.issue(auth, deviceId, stepUpProof);
  }

  // --- sharing a device (docs/specs/access-control.md) ------------------------------------------------------

  /**
   * Owner: a single-use invite for one role. With STEP_UP_REQUIRED=1 it needs `X-Obda-Step-Up` made for
   * `share:<deviceId>`: a stolen session alone cannot hand out the car.
   */
  async createAccessInvite(
    auth: AuthContext,
    deviceId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<InviteView & { token: string }> {
    const input = parseInput(createInviteSchema, body);
    if (this.s.stepUp.requiredForCommands) {
      await this.s.stepUp.require(auth, stepUpProof, stepUpSharePurpose(deviceId));
    }
    return this.s.access.createInvite(auth, deviceId, input);
  }

  async listDeviceAccess(auth: AuthContext, deviceId: string): Promise<DeviceAccessView> {
    return this.s.access.listForDevice(auth.userId, deviceId);
  }

  async cancelAccessInvite(auth: AuthContext, deviceId: string, inviteId: string): Promise<void> {
    await this.s.access.cancelInvite(auth, deviceId, inviteId);
  }

  /** The owner revokes a share, or the person it was shared with leaves it. */
  async endAccessGrant(auth: AuthContext, deviceId: string, grantId: string): Promise<void> {
    await this.s.access.endGrant(auth, deviceId, grantId);
  }

  async acceptAccessInvite(auth: AuthContext, body: unknown): Promise<SharedDeviceView> {
    return this.s.access.accept(auth, parseInput(acceptInviteSchema, body));
  }

  async listSharedDevices(auth: AuthContext): Promise<SharedDeviceView[]> {
    return this.s.access.listShared(auth.userId);
  }

  /** One device shared with the caller: what the share allows and the device state for the remote screen. */
  async getSharedDevice(auth: AuthContext, deviceId: string): Promise<SharedDeviceDetailView> {
    return this.s.access.sharedDetail(auth.userId, deviceId);
  }

  async getCommand(auth: AuthContext, deviceId: string, commandId: string): Promise<CommandView> {
    return this.s.commands.get(auth.userId, deviceId, commandId);
  }

  async listCommands(auth: AuthContext, deviceId: string, query: unknown): Promise<CommandPage> {
    return this.s.commands.list(auth.userId, deviceId, parseInput(commandListQuerySchema, query ?? {}));
  }

  private id(raw: string): string {
    const parsed = uuidSchema.safeParse(raw);
    if (!parsed.success) throw badRequest("invalid_id");
    return parsed.data;
  }
}
