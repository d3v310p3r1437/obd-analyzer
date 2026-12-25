import type { DtcLookup } from "@obda/dtc-kb";
import { type Diagnosis, diagnosisRequestSchema } from "@obda/diag-ai";
import {
  stepUpAccountPurpose,
  stepUpCommandPurpose,
  stepUpOrgInvitePurpose,
  stepUpOrgTransferPurpose,
  stepUpSharePurpose,
  stepUpSmsKeyRevokePurpose,
  stepUpUnbindPurpose,
} from "@obda/protocol";
import { z } from "zod";
import {
  type DeviceAccessView,
  type GrantView,
  type InviteView,
  type SharedDeviceDetailView,
  type SharedDeviceView,
  acceptInviteSchema,
  createInviteSchema,
  setLocationSchema,
} from "../access/access-service.js";
import type { ActivityEntry } from "../access/activity-service.js";
import {
  type CarOrgView,
  type MemberView,
  type OrgDetailView,
  type OrgDeviceView,
  type OrgInviteView,
  type OrgSummaryView,
  type ServiceAccessView,
  addOrgDeviceSchema,
  createGroupSchema,
  createOrgInviteSchema,
  createOrgSchema,
  createServiceTokenSchema,
  moveOrgDeviceSchema,
  orgTokenSchema,
  setEngineSchema,
  transferOrgSchema,
  updateMemberSchema,
} from "../access/org-service.js";
import type { OrgAuditEntry } from "../ports/orgs.js";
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
import type { SmsKeyGrantView, SmsKeyRevokeView, SmsKeyStatusView } from "../smskeys/sms-key-service.js";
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
import { ApiError, badRequest, notFound } from "../shared/errors.js";
import type { SessionClientKind } from "../ports/repositories.js";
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
  /** `web` for the web/PWA build. A request with an `Origin` header (any browser) is a web session anyway. */
  client: z.enum(["app", "web"]).optional(),
});

/**
 * A web session (browser) may not send these: its tokens and step-up key sit in sessionStorage and its
 * WebAuthn check runs only in the browser, so the server cannot tell that a person confirmed them.
 */
export const webClientNotAllowed = () => new ApiError(403, "web_client_not_allowed");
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

  /** `origin` = the request's `Origin` header: only browsers send one, so its presence marks a web session. */
  async verifyOtp(body: unknown, ip: string, origin?: string): Promise<LoginResult> {
    const input = parseInput(otpVerifySchema, body);
    const user = await this.s.otp.verifyCode({ phone: input.phone, code: input.code, ip });
    const clientKind: SessionClientKind =
      input.client === "web" || (origin !== undefined && origin.length > 0) ? "web" : "app";
    const tokens = await this.s.sessions.issue(user.userId, input.deviceName ?? null, clientKind);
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

  /** Signs out every device: needs `X-Obda-Step-Up` made for `account:logout_all`. */
  async logoutAll(auth: AuthContext, stepUpProof?: string): Promise<void> {
    await this.s.stepUp.require(auth, stepUpProof, stepUpAccountPurpose("logout_all"));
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

  /** Everything the account holds: needs `X-Obda-Step-Up` made for `account:export`. */
  async exportData(auth: AuthContext, stepUpProof?: string): Promise<DataExport> {
    await this.s.stepUp.require(auth, stepUpProof, stepUpAccountPurpose("export"));
    return this.s.privacy.exportData(auth.userId);
  }

  /** Irreversible: needs `{ confirm: "DELETE" }` and `X-Obda-Step-Up` made for `account:delete`. */
  async deleteAccount(auth: AuthContext, body: unknown, stepUpProof?: string): Promise<void> {
    parseInput(deleteAccountSchema, body);
    await this.s.stepUp.require(auth, stepUpProof, stepUpAccountPurpose("delete"));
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

  /**
   * Unbinds the device; its telemetry and alerts of this ownership are deleted. Needs `X-Obda-Step-Up` made
   * for `device:unbind:<deviceId>`.
   */
  async unbindDevice(auth: AuthContext, deviceId: string, stepUpProof?: string): Promise<void> {
    await this.s.stepUp.require(auth, stepUpProof, stepUpUnbindPurpose(deviceId));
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
   * The one step-up hook of the command route, kept outside the command service. The commands that need
   * `confirm: true` (UNLOCK, ENGINE_START, ENGINE_STOP) are refused from a web session, and with
   * STEP_UP_REQUIRED=1 (the default; production refuses 0) need a server-checked proof made for exactly
   * this device and command.
   */
  private async requireCommandStepUp(
    auth: AuthContext,
    deviceId: string,
    command: string,
    stepUpProof: string | undefined,
  ): Promise<void> {
    if (!isCommandCode(command) || !CONFIRM_REQUIRED.has(command)) return;
    if (auth.clientKind === "web") throw webClientNotAllowed();
    if (!this.s.stepUp.requiredForCommands) return;
    await this.s.stepUp.require(auth, stepUpProof, stepUpCommandPurpose(deviceId, command));
  }

  // --- SMS fallback key (proposal, device-provisioning §9) -------------------------------------------------

  async smsKeyStatus(auth: AuthContext, deviceId: string): Promise<SmsKeyStatusView> {
    return this.s.smsKeys.status(auth.userId, deviceId);
  }

  /**
   * K_user for the caller on this device; needs `X-Obda-Step-Up` made for `smskey:<deviceId>`. Never to a web
   * session: the key signs UNLOCK and ENGINE_* by SMS.
   */
  async issueSmsKey(auth: AuthContext, deviceId: string, stepUpProof?: string): Promise<SmsKeyGrantView> {
    if (auth.clientKind === "web") throw webClientNotAllowed();
    return this.s.smsKeys.issue(auth, deviceId, stepUpProof);
  }

  /**
   * "This phone was lost": the caller's SMS key (kid) on this device stops working on the car with the next
   * kid table. Always needs `X-Obda-Step-Up` made for `smskey-revoke:<deviceId>` (from the phone or browser
   * still in hand), like the other sensitive account routes.
   */
  async revokeSmsKey(auth: AuthContext, deviceId: string, stepUpProof?: string): Promise<SmsKeyRevokeView> {
    await this.s.stepUp.require(auth, stepUpProof, stepUpSmsKeyRevokePurpose(deviceId));
    return this.s.smsKeys.revoke(auth, deviceId);
  }

  // --- sharing a device (docs/specs/access-control.md) ------------------------------------------------------

  /**
   * Owner: a single-use invite for one role. Always needs `X-Obda-Step-Up` made for `share:<deviceId>:invite`:
   * a stolen session alone cannot hand out the car.
   */
  async createAccessInvite(
    auth: AuthContext,
    deviceId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<InviteView & { token: string }> {
    const input = parseInput(createInviteSchema, body);
    await this.s.stepUp.require(auth, stepUpProof, stepUpSharePurpose(deviceId, { kind: "invite" }));
    return this.s.access.createInvite(auth, deviceId, input);
  }

  async listDeviceAccess(auth: AuthContext, deviceId: string): Promise<DeviceAccessView> {
    return this.s.access.listForDevice(auth.userId, deviceId);
  }

  /** Owner: approves who joined through an engine-enabled invite; always needs a step-up for this share. */
  async approveAccessGrant(
    auth: AuthContext,
    deviceId: string,
    grantId: string,
    stepUpProof?: string,
  ): Promise<GrantView> {
    await this.s.stepUp.require(
      auth,
      stepUpProof,
      stepUpSharePurpose(deviceId, { kind: "approve", grantId }),
    );
    return this.s.access.approveGrant(auth, deviceId, grantId);
  }

  /** Owner: a share's "may see the position" switch; turning it on always needs a step-up for this share. */
  async setAccessGrantLocation(
    auth: AuthContext,
    deviceId: string,
    grantId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<GrantView> {
    const input = parseInput(setLocationSchema, body);
    if (input.allowed) {
      await this.s.stepUp.require(
        auth,
        stepUpProof,
        stepUpSharePurpose(deviceId, { kind: "locate", grantId }),
      );
    }
    return this.s.access.setLocation(auth, deviceId, grantId, input);
  }

  /** Car owner: the fleet the car is in, its key holders and engine switches. */
  async listDeviceOrgs(auth: AuthContext, deviceId: string): Promise<CarOrgView[]> {
    return this.s.orgs.listForCarOwner(auth.userId, deviceId);
  }

  /** Car owner: takes the car out of a fleet (also without being a member of it). */
  async removeDeviceFromOrg(auth: AuthContext, deviceId: string, orgId: string): Promise<void> {
    await this.s.orgs.removeDevice(auth, orgId, deviceId);
  }

  /** Car owner: what shared users and fleet members did with the car (current ownership period). */
  async deviceActivity(auth: AuthContext, deviceId: string): Promise<ActivityEntry[]> {
    return this.s.activity.forOwner(auth.userId, deviceId);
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

  // --- fleets and workshops (docs/specs/access-control.md §6) ------------------------------------------------

  async createOrg(auth: AuthContext, body: unknown): Promise<OrgDetailView> {
    return this.s.orgs.create(auth, parseInput(createOrgSchema, body));
  }

  async listOrgs(auth: AuthContext): Promise<OrgSummaryView[]> {
    return this.s.orgs.listMine(auth.userId);
  }

  async getOrg(auth: AuthContext, orgId: string): Promise<OrgDetailView> {
    return this.s.orgs.get(auth.userId, orgId);
  }

  async closeOrg(auth: AuthContext, orgId: string): Promise<void> {
    await this.s.orgs.close(auth, orgId);
  }

  async orgAudit(auth: AuthContext, orgId: string): Promise<OrgAuditEntry[]> {
    return this.s.orgs.auditLog(auth.userId, orgId);
  }

  async listOrgMembers(auth: AuthContext, orgId: string): Promise<MemberView[]> {
    return this.s.orgs.listMembers(auth.userId, orgId);
  }

  /** A single-use invite for one role and groups; always step-up for `org:<orgId>:invite`. */
  /** Organization owner: hands ownership to an admin; always needs a step-up for `org:<org>:transfer`. */
  async transferOrg(
    auth: AuthContext,
    orgId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<OrgDetailView> {
    const input = parseInput(transferOrgSchema, body);
    await this.s.stepUp.require(auth, stepUpProof, stepUpOrgTransferPurpose(orgId));
    return this.s.orgs.transferOwnership(auth, orgId, input);
  }

  async createOrgInvite(
    auth: AuthContext,
    orgId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<OrgInviteView & { token: string }> {
    const input = parseInput(createOrgInviteSchema, body);
    await this.s.stepUp.require(auth, stepUpProof, stepUpOrgInvitePurpose(orgId));
    return this.s.orgs.createInvite(auth, orgId, input);
  }

  async listOrgInvites(auth: AuthContext, orgId: string): Promise<OrgInviteView[]> {
    return this.s.orgs.listInvites(auth.userId, orgId);
  }

  async cancelOrgInvite(auth: AuthContext, orgId: string, inviteId: string): Promise<void> {
    await this.s.orgs.cancelInvite(auth, orgId, inviteId);
  }

  async acceptOrgInvite(auth: AuthContext, body: unknown): Promise<OrgDetailView> {
    return this.s.orgs.accept(auth, parseInput(orgTokenSchema, body));
  }

  async updateOrgMember(
    auth: AuthContext,
    orgId: string,
    memberId: string,
    body: unknown,
  ): Promise<MemberView> {
    return this.s.orgs.updateMember(auth, orgId, memberId, parseInput(updateMemberSchema, body));
  }

  async removeOrgMember(auth: AuthContext, orgId: string, memberId: string): Promise<void> {
    await this.s.orgs.removeMember(auth, orgId, memberId);
  }

  async createOrgGroup(
    auth: AuthContext,
    orgId: string,
    body: unknown,
  ): Promise<{ groupId: string; name: string }> {
    return this.s.orgs.createGroup(auth, orgId, parseInput(createGroupSchema, body));
  }

  async deleteOrgGroup(auth: AuthContext, orgId: string, groupId: string): Promise<void> {
    await this.s.orgs.deleteGroup(auth, orgId, groupId);
  }

  /** The car's owner puts their car in the fleet; always step-up for `share:<deviceId>:org:<orgId>`. */
  async addOrgDevice(
    auth: AuthContext,
    orgId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<OrgDeviceView> {
    const input = parseInput(addOrgDeviceSchema, body);
    await this.s.stepUp.require(
      auth,
      stepUpProof,
      stepUpSharePurpose(input.deviceId, { kind: "org", orgId }),
    );
    return this.s.orgs.addDevice(auth, orgId, input);
  }

  async listOrgDevices(auth: AuthContext, orgId: string): Promise<OrgDeviceView[]> {
    return this.s.orgs.listDevices(auth.userId, orgId);
  }

  async getOrgDevice(auth: AuthContext, orgId: string, deviceId: string): Promise<OrgDeviceView> {
    return this.s.orgs.getDevice(auth.userId, orgId, deviceId);
  }

  async moveOrgDevice(
    auth: AuthContext,
    orgId: string,
    deviceId: string,
    body: unknown,
  ): Promise<OrgDeviceView> {
    return this.s.orgs.moveDevice(auth, orgId, deviceId, parseInput(moveOrgDeviceSchema, body));
  }

  async removeOrgDevice(auth: AuthContext, orgId: string, deviceId: string): Promise<void> {
    await this.s.orgs.removeDevice(auth, orgId, deviceId);
  }

  /**
   * The car's owner turns engine start on or off for one member; always step-up for
   * `share:<deviceId>:engine:<memberId>`.
   */
  async setOrgEngine(
    auth: AuthContext,
    orgId: string,
    deviceId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<OrgDeviceView> {
    const input = parseInput(setEngineSchema, body);
    await this.s.stepUp.require(
      auth,
      stepUpProof,
      stepUpSharePurpose(deviceId, { kind: "engine", memberId: input.memberId }),
    );
    return this.s.orgs.setEngine(auth, orgId, deviceId, input);
  }

  async redeemServiceToken(auth: AuthContext, orgId: string, body: unknown): Promise<OrgDeviceView> {
    return this.s.orgs.redeemServiceToken(auth, orgId, parseInput(orgTokenSchema, body));
  }

  /** The car's owner: a single-use code for one workshop; always step-up for `share:<deviceId>:workshop`. */
  async createServiceToken(
    auth: AuthContext,
    deviceId: string,
    body: unknown,
    stepUpProof?: string,
  ): Promise<{ tokenId: string; token: string; durationHours: number; expiresAt: number }> {
    const input = parseInput(createServiceTokenSchema, body ?? {});
    await this.s.stepUp.require(auth, stepUpProof, stepUpSharePurpose(deviceId, { kind: "workshop" }));
    return this.s.orgs.createServiceToken(auth, deviceId, input);
  }

  async listServiceAccess(auth: AuthContext, deviceId: string): Promise<ServiceAccessView> {
    return this.s.orgs.listServiceAccess(auth.userId, deviceId);
  }

  async endServiceAccess(auth: AuthContext, deviceId: string, id: string): Promise<void> {
    await this.s.orgs.endServiceAccess(auth, deviceId, id);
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
