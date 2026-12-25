import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import type { Diagnosis } from "@obda/diag-ai";
import type { DtcLookup } from "@obda/dtc-kb";
import type {
  DeviceAccessView,
  GrantView,
  InviteView,
  SharedDeviceDetailView,
  SharedDeviceView,
} from "../access/access-service.js";
import type { ActivityEntry } from "../access/activity-service.js";
import type {
  CarOrgView,
  MemberView,
  OrgDetailView,
  OrgDeviceView,
  OrgInviteView,
  OrgSummaryView,
  ServiceAccessView,
} from "../access/org-service.js";
import type { OrgAuditEntry } from "../ports/orgs.js";
import type { AlertView } from "../alerts/alert-service.js";
import type { OtpRequestResult } from "../auth/otp-service.js";
import type { CommandPage, CommandView } from "../commands/command-service.js";
import type { DeviceView } from "../devices/device-service.js";
import type { SessionView, TokenPair } from "../auth/session-service.js";
import type { Api, LoginResult, MeView } from "../http/api.js";
import { type HttpRequestLike, authOf, headerValue } from "../http/http-core.js";
import { STEP_UP_HEADER, type StepUpChallengeView } from "../auth/step-up-service.js";
import type { SmsKeyGrantView, SmsKeyRevokeView, SmsKeyStatusView } from "../smskeys/sms-key-service.js";
import type { DataExport } from "../privacy/privacy-service.js";
import type {
  ReportSummaryView,
  ReportView,
  SharedReportView,
  ShareLinkView,
} from "../reports/report-service.js";
import type { PullResult, PushResult } from "../sync/sync-service.js";
import type { TelemetryPage, TelemetryView } from "../telemetry/telemetry-service.js";
import type { VehicleView } from "../vehicles/vehicle-service.js";
import { API, Public } from "./auth.guard.js";

/*
 * Thin NestJS controllers: each route only extracts raw input and calls the framework-free `Api`, which
 * validates with zod and enforces ownership through the authenticated user id. Bodies are `unknown` on
 * purpose: nothing here trusts a TypeScript type for client data.
 */

/** The step-up proof header (`<challengeId>.<signature>`), if the request has one. */
const stepUpProofOf = (req: HttpRequestLike) => headerValue(req.headers[STEP_UP_HEADER]);

@Controller("v1/auth")
export class AuthController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Public()
  @Post("otp/request")
  @HttpCode(202)
  requestOtp(@Body() body: unknown, @Req() req: HttpRequestLike): Promise<OtpRequestResult> {
    return this.api.requestOtp(body, this.api.clientIp(req));
  }

  @Public()
  @Post("otp/verify")
  @HttpCode(200)
  verifyOtp(@Body() body: unknown, @Req() req: HttpRequestLike): Promise<LoginResult> {
    return this.api.verifyOtp(body, this.api.clientIp(req), headerValue(req.headers.origin));
  }

  @Public()
  @Post("refresh")
  @HttpCode(200)
  refresh(@Body() body: unknown): Promise<TokenPair> {
    return this.api.refresh(body);
  }

  @Post("logout")
  @HttpCode(204)
  async logout(@Req() req: HttpRequestLike): Promise<void> {
    await this.api.logout(authOf(req));
  }

  @Post("logout-all")
  @HttpCode(204)
  async logoutAll(@Req() req: HttpRequestLike): Promise<void> {
    await this.api.logoutAll(authOf(req), stepUpProofOf(req));
  }

  @Get("sessions")
  sessions(@Req() req: HttpRequestLike): Promise<SessionView[]> {
    return this.api.listSessions(authOf(req));
  }

  /** Server-checked step-up: `{ purpose }` → a single-use challenge to sign after biometric/PIN. */
  @Post("step-up/challenge")
  @HttpCode(200)
  stepUpChallenge(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<StepUpChallengeView> {
    return this.api.stepUpChallenge(authOf(req), body);
  }
}

@Controller("v1/me")
export class MeController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get()
  me(@Req() req: HttpRequestLike): Promise<MeView> {
    return this.api.me(authOf(req));
  }

  @Get("export")
  exportData(@Req() req: HttpRequestLike): Promise<DataExport> {
    return this.api.exportData(authOf(req), stepUpProofOf(req));
  }

  /** Body `{ "confirm": "DELETE" }`. Deletes the account and all of its data. */
  @Delete()
  @HttpCode(204)
  async deleteAccount(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<void> {
    await this.api.deleteAccount(authOf(req), body, stepUpProofOf(req));
  }
}

@Controller("v1/vehicles")
export class VehiclesController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get()
  list(@Req() req: HttpRequestLike): Promise<VehicleView[]> {
    return this.api.listVehicles(authOf(req));
  }

  @Post()
  create(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<VehicleView> {
    return this.api.createVehicle(authOf(req), body);
  }

  @Post("match")
  @HttpCode(200)
  match(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<VehicleView> {
    return this.api.matchVehicle(authOf(req), body);
  }

  @Get(":id")
  get(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<VehicleView> {
    return this.api.getVehicle(authOf(req), id);
  }

  @Patch(":id")
  update(@Req() req: HttpRequestLike, @Param("id") id: string, @Body() body: unknown): Promise<VehicleView> {
    return this.api.updateVehicle(authOf(req), id, body);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Req() req: HttpRequestLike, @Param("id") id: string, @Query() query: unknown): Promise<void> {
    await this.api.deleteVehicle(authOf(req), id, query);
  }
}

@Controller("v1/reports")
export class ReportsController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get()
  list(@Req() req: HttpRequestLike, @Query() query: unknown): Promise<ReportSummaryView[]> {
    return this.api.listReports(authOf(req), query);
  }

  @Post()
  create(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<ReportSummaryView> {
    return this.api.createReport(authOf(req), body);
  }

  @Get(":id")
  get(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<ReportView> {
    return this.api.getReport(authOf(req), id);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<void> {
    await this.api.deleteReport(authOf(req), id);
  }

  @Post(":id/share-links")
  createShareLink(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<ShareLinkView & { token: string }> {
    return this.api.createShareLink(authOf(req), id, body);
  }

  @Get(":id/share-links")
  listShareLinks(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<ShareLinkView[]> {
    return this.api.listShareLinks(authOf(req), id);
  }

  @Delete(":id/share-links/:linkId")
  @HttpCode(204)
  async revokeShareLink(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("linkId") linkId: string,
  ): Promise<void> {
    await this.api.revokeShareLink(authOf(req), id, linkId);
  }
}

/** Public, read-only view of a shared report. The token in the path is the only credential. */
@Controller("v1/shared")
export class SharedController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Public()
  @Get(":token")
  view(@Param("token") token: string): Promise<SharedReportView> {
    return this.api.viewShared(token);
  }
}

@Controller("v1/sync")
export class SyncController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get("pull")
  pull(@Req() req: HttpRequestLike, @Query() query: unknown): Promise<PullResult> {
    return this.api.pull(authOf(req), query);
  }

  @Post("push")
  @HttpCode(200)
  push(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<{ results: PushResult[] }> {
    return this.api.push(authOf(req), body);
  }
}

/** AI diagnosis assistant (PLAN §6.4). Signed-in users only; rate-limited per user. */
@Controller("v1/ai")
export class AiController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Post("diagnose")
  @HttpCode(200)
  diagnose(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<Diagnosis> {
    return this.api.diagnose(authOf(req), body);
  }
}

/** DTC knowledge base lookups. */
@Controller("v1/kb")
export class KbController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get("dtc/:code")
  lookup(@Req() req: HttpRequestLike, @Param("code") code: string, @Query() query: unknown): DtcLookup {
    return this.api.lookupDtc(authOf(req), code, query);
  }
}

/**
 * The caller's telematics devices (P3-06): claim with the printed code, read telemetry and alerts, unbind,
 * send remote commands (P4-01).
 * Factory provisioning (register, certificates) has no route: it waits for an operator auth decision.
 */
@Controller("v1/devices")
export class DevicesController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get()
  list(@Req() req: HttpRequestLike): Promise<DeviceView[]> {
    return this.api.listDevices(authOf(req));
  }

  @Post("claim")
  @HttpCode(200)
  claim(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<DeviceView> {
    return this.api.claimDevice(authOf(req), body);
  }

  @Get(":id")
  get(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<DeviceView> {
    return this.api.getDevice(authOf(req), id);
  }

  @Patch(":id")
  update(@Req() req: HttpRequestLike, @Param("id") id: string, @Body() body: unknown): Promise<DeviceView> {
    return this.api.updateDevice(authOf(req), id, body);
  }

  @Delete(":id")
  @HttpCode(204)
  async unbind(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<void> {
    await this.api.unbindDevice(authOf(req), id, stepUpProofOf(req));
  }

  @Get(":id/telemetry/latest")
  latest(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<{ point: TelemetryView | null }> {
    return this.api.latestTelemetry(authOf(req), id);
  }

  @Get(":id/telemetry")
  telemetry(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Query() query: unknown,
  ): Promise<TelemetryPage> {
    return this.api.telemetryRange(authOf(req), id, query);
  }

  @Get(":id/alerts")
  alerts(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Query() query: unknown,
  ): Promise<AlertView[]> {
    return this.api.listAlerts(authOf(req), id, query);
  }

  /** Remote command (P4-01): signed and published over MQTT; follow it with GET …/commands/:commandId. */
  @Post(":id/commands")
  @HttpCode(202)
  createCommand(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<CommandView> {
    return this.api.createCommand(authOf(req), id, body, stepUpProofOf(req));
  }

  /** SMS fallback: the caller's current kid on the device and whether the server can deliver keys. */
  @Get(":id/sms-key")
  smsKeyStatus(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<SmsKeyStatusView> {
    return this.api.smsKeyStatus(authOf(req), id);
  }

  /** SMS fallback: K_user for the caller; needs the `X-Obda-Step-Up` header made for `smskey:<id>`. */
  @Post(":id/sms-key")
  @HttpCode(200)
  issueSmsKey(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<SmsKeyGrantView> {
    return this.api.issueSmsKey(authOf(req), id, stepUpProofOf(req));
  }

  /**
   * "This phone was lost": revokes the caller's SMS key (kid) on the device through the kid table and gives a
   * new kid; with step-up on, needs `X-Obda-Step-Up` made for `smskey-revoke:<id>`.
   */
  @Post(":id/sms-key/lost")
  @HttpCode(200)
  revokeSmsKey(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<SmsKeyRevokeView> {
    return this.api.revokeSmsKey(authOf(req), id, stepUpProofOf(req));
  }

  /** Owner: who else may use the device (open shares and invites). */
  @Get(":id/access")
  access(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<DeviceAccessView> {
    return this.api.listDeviceAccess(authOf(req), id);
  }

  /** Owner: a single-use invite; with step-up on, needs `X-Obda-Step-Up` made for `share:<id>`. */
  @Post(":id/access/invites")
  @HttpCode(201)
  createInvite(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<InviteView & { token: string }> {
    return this.api.createAccessInvite(authOf(req), id, body, stepUpProofOf(req));
  }

  @Delete(":id/access/invites/:inviteId")
  @HttpCode(204)
  async cancelInvite(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("inviteId") inviteId: string,
  ): Promise<void> {
    await this.api.cancelAccessInvite(authOf(req), id, inviteId);
  }

  /** The owner revokes a share, or the person it was shared with leaves it. */
  @Delete(":id/access/grants/:grantId")
  @HttpCode(204)
  async endGrant(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("grantId") grantId: string,
  ): Promise<void> {
    await this.api.endAccessGrant(authOf(req), id, grantId);
  }

  /** Owner: approves who joined through an engine-enabled invite; needs `share:<id>:approve:<grant>`. */
  @Post(":id/access/grants/:grantId/approve")
  @HttpCode(200)
  approveGrant(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("grantId") grantId: string,
  ): Promise<GrantView> {
    return this.api.approveAccessGrant(authOf(req), id, grantId, stepUpProofOf(req));
  }

  /** Owner: a share's "may see the position" switch; on needs `share:<id>:locate:<grant>`. */
  @Put(":id/access/grants/:grantId/location")
  setGrantLocation(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("grantId") grantId: string,
    @Body() body: unknown,
  ): Promise<GrantView> {
    return this.api.setAccessGrantLocation(authOf(req), id, grantId, body, stepUpProofOf(req));
  }

  /** Car owner: the fleet the car is in, who of it holds a key and whose engine switch is on. */
  @Get(":id/orgs")
  orgs(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<CarOrgView[]> {
    return this.api.listDeviceOrgs(authOf(req), id);
  }

  /** Car owner: takes the car out of that fleet. */
  @Delete(":id/orgs/:orgId")
  @HttpCode(204)
  async leaveOrg(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("orgId") orgId: string,
  ): Promise<void> {
    await this.api.removeDeviceFromOrg(authOf(req), id, orgId);
  }

  /** Car owner: what shared users and fleet members did with the car (newest first, current owner only). */
  @Get(":id/activity")
  activity(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<ActivityEntry[]> {
    return this.api.deviceActivity(authOf(req), id);
  }

  /** Car owner: workshops that can see the car, and unused service codes. */
  @Get(":id/service-access")
  serviceAccess(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<ServiceAccessView> {
    return this.api.listServiceAccess(authOf(req), id);
  }

  /** Car owner: a single-use code for one workshop; with step-up on, needs `share:<id>`. */
  @Post(":id/service-access")
  @HttpCode(201)
  createServiceToken(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<{ tokenId: string; token: string; durationHours: number; expiresAt: number }> {
    return this.api.createServiceToken(authOf(req), id, body, stepUpProofOf(req));
  }

  /** Car owner: cancels an unused code or ends a workshop's look at the car. */
  @Delete(":id/service-access/:accessId")
  @HttpCode(204)
  async endServiceAccess(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("accessId") accessId: string,
  ): Promise<void> {
    await this.api.endServiceAccess(authOf(req), id, accessId);
  }

  @Get(":id/commands")
  listCommands(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Query() query: unknown,
  ): Promise<CommandPage> {
    return this.api.listCommands(authOf(req), id, query);
  }

  @Get(":id/commands/:commandId")
  getCommand(
    @Req() req: HttpRequestLike,
    @Param("id") id: string,
    @Param("commandId") commandId: string,
  ): Promise<CommandView> {
    return this.api.getCommand(authOf(req), id, commandId);
  }
}

/** Devices other people shared with the caller, and accepting an invite (docs/specs/access-control.md). */
@Controller("v1/access")
export class AccessController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get("shared")
  shared(@Req() req: HttpRequestLike): Promise<SharedDeviceView[]> {
    return this.api.listSharedDevices(authOf(req));
  }

  @Get("shared/:id")
  sharedDevice(@Req() req: HttpRequestLike, @Param("id") id: string): Promise<SharedDeviceDetailView> {
    return this.api.getSharedDevice(authOf(req), id);
  }

  @Post("accept")
  @HttpCode(200)
  accept(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<SharedDeviceView> {
    return this.api.acceptAccessInvite(authOf(req), body);
  }
}

/** Fleets and workshops (docs/specs/access-control.md §6). A non-member gets 404 for all of an organization. */
@Controller("v1/orgs")
export class OrgsController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get()
  list(@Req() req: HttpRequestLike): Promise<OrgSummaryView[]> {
    return this.api.listOrgs(authOf(req));
  }

  @Post()
  @HttpCode(201)
  create(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<OrgDetailView> {
    return this.api.createOrg(authOf(req), body);
  }

  @Post("accept")
  @HttpCode(200)
  accept(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<OrgDetailView> {
    return this.api.acceptOrgInvite(authOf(req), body);
  }

  @Get(":org")
  get(@Req() req: HttpRequestLike, @Param("org") org: string): Promise<OrgDetailView> {
    return this.api.getOrg(authOf(req), org);
  }

  @Delete(":org")
  @HttpCode(204)
  async close(@Req() req: HttpRequestLike, @Param("org") org: string): Promise<void> {
    await this.api.closeOrg(authOf(req), org);
  }

  /** Owner: hands the organization to an admin; needs `X-Obda-Step-Up` made for `org:<org>:transfer`. */
  @Post(":org/transfer")
  @HttpCode(200)
  transfer(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Body() body: unknown,
  ): Promise<OrgDetailView> {
    return this.api.transferOrg(authOf(req), org, body, stepUpProofOf(req));
  }

  @Get(":org/audit")
  audit(@Req() req: HttpRequestLike, @Param("org") org: string): Promise<OrgAuditEntry[]> {
    return this.api.orgAudit(authOf(req), org);
  }

  @Get(":org/members")
  members(@Req() req: HttpRequestLike, @Param("org") org: string): Promise<MemberView[]> {
    return this.api.listOrgMembers(authOf(req), org);
  }

  @Patch(":org/members/:member")
  updateMember(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("member") member: string,
    @Body() body: unknown,
  ): Promise<MemberView> {
    return this.api.updateOrgMember(authOf(req), org, member, body);
  }

  @Delete(":org/members/:member")
  @HttpCode(204)
  async removeMember(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("member") member: string,
  ): Promise<void> {
    await this.api.removeOrgMember(authOf(req), org, member);
  }

  @Get(":org/invites")
  invites(@Req() req: HttpRequestLike, @Param("org") org: string): Promise<OrgInviteView[]> {
    return this.api.listOrgInvites(authOf(req), org);
  }

  /** With step-up on, needs `X-Obda-Step-Up` made for `share:<org>`. */
  @Post(":org/invites")
  @HttpCode(201)
  createInvite(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Body() body: unknown,
  ): Promise<OrgInviteView & { token: string }> {
    return this.api.createOrgInvite(authOf(req), org, body, stepUpProofOf(req));
  }

  @Delete(":org/invites/:invite")
  @HttpCode(204)
  async cancelInvite(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("invite") invite: string,
  ): Promise<void> {
    await this.api.cancelOrgInvite(authOf(req), org, invite);
  }

  @Post(":org/groups")
  @HttpCode(201)
  createGroup(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Body() body: unknown,
  ): Promise<{ groupId: string; name: string }> {
    return this.api.createOrgGroup(authOf(req), org, body);
  }

  @Delete(":org/groups/:group")
  @HttpCode(204)
  async deleteGroup(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("group") group: string,
  ): Promise<void> {
    await this.api.deleteOrgGroup(authOf(req), org, group);
  }

  @Get(":org/devices")
  devices(@Req() req: HttpRequestLike, @Param("org") org: string): Promise<OrgDeviceView[]> {
    return this.api.listOrgDevices(authOf(req), org);
  }

  /** The car's owner adds their car; with step-up on, needs `share:<deviceId>`. */
  @Post(":org/devices")
  @HttpCode(201)
  addDevice(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Body() body: unknown,
  ): Promise<OrgDeviceView> {
    return this.api.addOrgDevice(authOf(req), org, body, stepUpProofOf(req));
  }

  @Get(":org/devices/:device")
  device(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("device") device: string,
  ): Promise<OrgDeviceView> {
    return this.api.getOrgDevice(authOf(req), org, device);
  }

  @Patch(":org/devices/:device")
  moveDevice(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("device") device: string,
    @Body() body: unknown,
  ): Promise<OrgDeviceView> {
    return this.api.moveOrgDevice(authOf(req), org, device, body);
  }

  @Delete(":org/devices/:device")
  @HttpCode(204)
  async removeDevice(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("device") device: string,
  ): Promise<void> {
    await this.api.removeOrgDevice(authOf(req), org, device);
  }

  /** The car's owner only; with step-up on, needs `share:<deviceId>`. */
  @Put(":org/devices/:device/engine")
  setEngine(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Param("device") device: string,
    @Body() body: unknown,
  ): Promise<OrgDeviceView> {
    return this.api.setOrgEngine(authOf(req), org, device, body, stepUpProofOf(req));
  }

  /** A workshop redeems a car owner's service code. */
  @Post(":org/service/redeem")
  @HttpCode(201)
  redeem(
    @Req() req: HttpRequestLike,
    @Param("org") org: string,
    @Body() body: unknown,
  ): Promise<OrgDeviceView> {
    return this.api.redeemServiceToken(authOf(req), org, body);
  }
}

export const CONTROLLERS = [
  AuthController,
  MeController,
  VehiclesController,
  ReportsController,
  SharedController,
  SyncController,
  AiController,
  KbController,
  DevicesController,
  AccessController,
  OrgsController,
];
