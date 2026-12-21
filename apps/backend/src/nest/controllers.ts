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
  Query,
  Req,
} from "@nestjs/common";
import type { Diagnosis } from "@obda/diag-ai";
import type { DtcLookup } from "@obda/dtc-kb";
import type {
  DeviceAccessView,
  InviteView,
  SharedDeviceDetailView,
  SharedDeviceView,
} from "../access/access-service.js";
import type { AlertView } from "../alerts/alert-service.js";
import type { OtpRequestResult } from "../auth/otp-service.js";
import type { CommandPage, CommandView } from "../commands/command-service.js";
import type { DeviceView } from "../devices/device-service.js";
import type { SessionView, TokenPair } from "../auth/session-service.js";
import type { Api, LoginResult, MeView } from "../http/api.js";
import { type HttpRequestLike, authOf, headerValue } from "../http/http-core.js";
import { STEP_UP_HEADER, type StepUpChallengeView } from "../auth/step-up-service.js";
import type { SmsKeyGrantView, SmsKeyStatusView } from "../smskeys/sms-key-service.js";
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
    return this.api.verifyOtp(body, this.api.clientIp(req));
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
    await this.api.logoutAll(authOf(req));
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

/** The step-up proof header (`<challengeId>.<signature>`), if the request has one. */
const stepUpProofOf = (req: HttpRequestLike) => headerValue(req.headers[STEP_UP_HEADER]);

@Controller("v1/me")
export class MeController {
  constructor(@Inject(API) private readonly api: Api) {}

  @Get()
  me(@Req() req: HttpRequestLike): Promise<MeView> {
    return this.api.me(authOf(req));
  }

  @Get("export")
  exportData(@Req() req: HttpRequestLike): Promise<DataExport> {
    return this.api.exportData(authOf(req));
  }

  /** Body `{ "confirm": "DELETE" }`. Deletes the account and all of its data. */
  @Delete()
  @HttpCode(204)
  async deleteAccount(@Req() req: HttpRequestLike, @Body() body: unknown): Promise<void> {
    await this.api.deleteAccount(authOf(req), body);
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
    await this.api.unbindDevice(authOf(req), id);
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
];
