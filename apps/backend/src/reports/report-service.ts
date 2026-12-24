import { utf8Encode } from "@obda/core";
import { z } from "zod";
import type { ShareLinkPolicy } from "../config.js";
import type { JsonValue, ReportData, StoredRecord } from "../ports/records.js";
import type { ShareLinkRepository } from "../ports/repositories.js";
import type { Clock } from "../shared/clock.js";
import { type ServerKeys, keyedHash, randomToken, randomUuid } from "../shared/crypto.js";
import { ApiError, badRequest, conflict, notFound } from "../shared/errors.js";
import { REPORT_CONTENT_LIMITS, checkJson } from "../shared/json.js";
import type { Logger } from "../shared/logger.js";
import { timestampSchema, uuidSchema } from "../shared/schemas.js";
import { MASKED_VIN, isMaskedVin, scrubText, scrubVins, shareMaskVin, shareMaskVins } from "../shared/vin.js";
import type { RecordStore } from "../sync/record-store.js";

/** Largest stored report body (UTF-8 JSON). */
export const MAX_REPORT_CONTENT_BYTES = 256 * 1024;
export const SHARE_TOKEN_FORMAT = /^sh_[A-Za-z0-9_-]{43}$/;

const contentSchema = z.custom<JsonValue>(
  (v) => checkJson(v, REPORT_CONTENT_LIMITS) === null,
  "content must be plain JSON within the size/depth limits",
);

/**
 * A diagnostic report as uploaded by the app (built from its `ReportModel`). The client sends the masked
 * VIN only; any VIN-like value inside `content` is masked again on the server before storing.
 */
export const reportInputSchema = z.strictObject({
  vehicleId: uuidSchema.nullable().default(null),
  generatedAt: timestampSchema,
  title: z.string().trim().min(1).max(120).nullable().default(null),
  vinMasked: z
    .string()
    .max(20)
    .regex(MASKED_VIN, "masked VIN (at most 6 visible characters)")
    .refine(isMaskedVin, "masked VIN (at least half of it hidden)")
    .nullable()
    .default(null),
  summary: z.strictObject({
    totalCodes: z.number().int().min(0).max(10_000),
    worstSeverity: z.number().int().min(0).max(10).nullable(),
    mil: z.boolean().nullable(),
    reportedDtcCount: z.number().int().min(0).max(10_000).nullable(),
  }),
  content: contentSchema,
});
export type ReportInput = z.infer<typeof reportInputSchema>;

export const createReportSchema = reportInputSchema.extend({ id: uuidSchema.optional() });

export const createShareLinkSchema = z.strictObject({
  /** Lifetime of the link; default and maximum come from the share-link policy. */
  ttlSeconds: z.number().int().min(60).optional(),
});

export interface ReportSummaryView {
  id: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  vehicleId: string | null;
  generatedAt: number;
  title: string | null;
  vinMasked: string | null;
  summary: ReportData["summary"];
  sizeBytes: number;
}

export interface ReportView extends ReportSummaryView {
  content: JsonValue;
}

export interface ShareLinkView {
  id: string;
  reportId: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  active: boolean;
}

/** Read-only view behind a share link: no user, vehicle id, name or full VIN. */
export interface SharedReportView {
  expiresAt: number;
  vehicle: { make: string | null; model: string | null; year: number | null } | null;
  report: {
    generatedAt: number;
    title: string | null;
    vinMasked: string | null;
    summary: ReportData["summary"];
    content: JsonValue;
  };
}

export interface ReportServiceDeps {
  store: RecordStore;
  shareLinks: ShareLinkRepository;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
  policy: ShareLinkPolicy;
}

/** Turns validated input into stored data: masks VIN-like values (title and content) and enforces the size limit. */
export function toReportData(input: ReportInput, logger?: Logger): ReportData {
  const scrubbed = scrubVins({ title: input.title, content: input.content });
  const { title, content } = scrubbed.value;
  const masked = scrubbed.masked;
  if (masked > 0) logger?.warn("report upload contained VIN-like values; masked", { masked });
  const sizeBytes = utf8Encode(JSON.stringify(content)).length;
  if (sizeBytes > MAX_REPORT_CONTENT_BYTES) throw new ApiError(413, "report_too_large");
  return {
    vehicleId: input.vehicleId,
    generatedAt: input.generatedAt,
    title,
    vinMasked: input.vinMasked,
    summary: input.summary,
    content,
    sizeBytes,
  };
}

export function reportSummaryView(record: StoredRecord<"report">): ReportSummaryView {
  const d = record.data;
  if (!d) throw notFound();
  return {
    id: record.id,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    vehicleId: d.vehicleId,
    generatedAt: d.generatedAt,
    title: d.title,
    vinMasked: d.vinMasked,
    summary: d.summary,
    sizeBytes: d.sizeBytes,
  };
}

export function reportView(record: StoredRecord<"report">): ReportView {
  const summary = reportSummaryView(record);
  return { ...summary, content: record.data?.content ?? null };
}

/** Diagnostic reports of the signed-in user, and time-limited share links for repair shops. */
export class ReportService {
  constructor(private readonly deps: ReportServiceDeps) {}

  async list(userId: string, filter: { vehicleId?: string } = {}): Promise<ReportSummaryView[]> {
    const records = await this.deps.store.list(userId, "report");
    return records
      .filter((r) => filter.vehicleId === undefined || r.data?.vehicleId === filter.vehicleId)
      .map(reportSummaryView)
      .sort((a, b) => b.generatedAt - a.generatedAt);
  }

  async get(userId: string, id: string): Promise<ReportView> {
    return reportView(await this.live(userId, id));
  }

  async create(userId: string, input: z.infer<typeof createReportSchema>): Promise<ReportSummaryView> {
    const { id: requestedId, ...rest } = input;
    const data = toReportData(rest, this.deps.logger);
    await this.assertVehicle(userId, data.vehicleId);
    const result = await this.deps.store.write(userId, "report", requestedId ?? randomUuid(), null, data);
    if (result.status === "conflict") throw conflict("id_exists");
    return reportSummaryView(result.record);
  }

  async delete(userId: string, id: string): Promise<void> {
    const current = await this.live(userId, id);
    const result = await this.deps.store.write(userId, "report", id, current.version, null);
    if (result.status === "conflict") throw conflict("version_conflict");
    await this.deps.shareLinks.revokeAllForReport(userId, id, this.deps.clock.now());
  }

  async createShareLink(
    userId: string,
    reportId: string,
    input: z.infer<typeof createShareLinkSchema>,
  ): Promise<ShareLinkView & { token: string }> {
    const { clock, policy, shareLinks } = this.deps;
    await this.live(userId, reportId);
    const ttlMs = input.ttlSeconds === undefined ? policy.defaultTtlMs : input.ttlSeconds * 1000;
    if (ttlMs > policy.maxTtlMs) throw badRequest("ttl_too_long");
    const now = clock.now();
    const active = (await shareLinks.listForReport(userId, reportId)).filter((l) => isActive(l, now));
    if (active.length >= policy.maxActivePerReport) throw conflict("too_many_share_links");

    const token = randomToken("sh");
    const link = {
      id: randomUuid(),
      userId,
      reportId,
      tokenHash: this.tokenHash(token),
      createdAt: now,
      expiresAt: now + ttlMs,
      revokedAt: null,
    };
    await shareLinks.put(link);
    this.deps.logger.info("share link created", { linkId: link.id, reportId });
    return { ...shareLinkView(link, now), token };
  }

  async listShareLinks(userId: string, reportId: string): Promise<ShareLinkView[]> {
    await this.live(userId, reportId);
    const now = this.deps.clock.now();
    return (await this.deps.shareLinks.listForReport(userId, reportId)).map((l) => shareLinkView(l, now));
  }

  async revokeShareLink(userId: string, reportId: string, linkId: string): Promise<void> {
    const links = await this.deps.shareLinks.listForReport(userId, reportId);
    if (!links.some((l) => l.id === linkId)) throw notFound();
    await this.deps.shareLinks.revoke(userId, linkId, this.deps.clock.now());
  }

  /** Public, unauthenticated: the token is the only credential. Unknown, expired and revoked look alike. */
  async getShared(token: string): Promise<SharedReportView> {
    if (!SHARE_TOKEN_FORMAT.test(token)) throw notFound();
    const now = this.deps.clock.now();
    const link = await this.deps.shareLinks.getByTokenHash(this.tokenHash(token));
    if (!link || !isActive(link, now)) throw notFound();
    const report = await this.deps.store.get(link.userId, "report", link.reportId);
    if (!report || report.deleted || !report.data) throw notFound();
    const d = report.data;
    let vehicle: SharedReportView["vehicle"] = null;
    if (d.vehicleId) {
      const v = await this.deps.store.get(link.userId, "vehicle", d.vehicleId);
      if (v?.data && !v.deleted) vehicle = { make: v.data.make, model: v.data.model, year: v.data.year };
    }
    return {
      expiresAt: link.expiresAt,
      vehicle,
      // Masked again on the way out (defence in depth, also covers data stored before a scrub rule existed),
      // then cut to the last 4 characters: a share view shows less of the VIN than the owner's own screens.
      report: {
        generatedAt: d.generatedAt,
        title: shareMaskVins(scrubText(d.title)),
        vinMasked: d.vinMasked !== null && isMaskedVin(d.vinMasked) ? shareMaskVin(d.vinMasked) : null,
        summary: d.summary,
        content: shareMaskVins(scrubVins(d.content).value),
      },
    };
  }

  /** Retention job: links that expired or were revoked more than `graceMs` ago are deleted. */
  async purgeEndedLinks(graceMs: number): Promise<number> {
    const deleted = await this.deps.shareLinks.deleteEndedBefore(this.deps.clock.now() - graceMs);
    if (deleted > 0) this.deps.logger.info("share link retention", { deleted });
    return deleted;
  }

  /** A report may reference only a live vehicle of the same user. */
  async assertVehicle(userId: string, vehicleId: string | null): Promise<void> {
    if (vehicleId === null) return;
    const v = await this.deps.store.get(userId, "vehicle", vehicleId);
    if (!v || v.deleted) throw badRequest("unknown_vehicle");
  }

  private async live(userId: string, id: string): Promise<StoredRecord<"report">> {
    const record = await this.deps.store.get(userId, "report", id);
    if (!record || record.deleted) throw notFound();
    return record;
  }

  private tokenHash(token: string): string {
    return keyedHash(this.deps.keys.share, "share", token);
  }
}

function isActive(link: { revokedAt: number | null; expiresAt: number }, now: number): boolean {
  return link.revokedAt === null && link.expiresAt > now;
}

function shareLinkView(
  link: { id: string; reportId: string; createdAt: number; expiresAt: number; revokedAt: number | null },
  now: number,
): ShareLinkView {
  return {
    id: link.id,
    reportId: link.reportId,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
    revokedAt: link.revokedAt,
    active: isActive(link, now),
  };
}
