import { z } from "zod";
import type { ShareLinkRepository, RecordRepository } from "../ports/repositories.js";
import {
  RECORD_KINDS,
  type RecordDataMap,
  type RecordKind,
  type ReportData,
  type StoredRecord,
} from "../ports/records.js";
import type { Clock } from "../shared/clock.js";
import type { ServerKeys } from "../shared/crypto.js";
import { ApiError, badRequest } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { uuidSchema, versionSchema } from "../shared/schemas.js";
import { reportInputSchema, toReportData } from "../reports/report-service.js";
import { scrubText } from "../shared/vin.js";
import {
  mergeVehicle,
  newVehicleData,
  vehicleFieldsSchema,
  vehicleSyncData,
} from "../vehicles/vehicle-service.js";
import type { ConflictReason, RecordStore, WriteResult } from "./record-store.js";

export const MAX_PUSH_CHANGES = 100;
export const DEFAULT_PULL_LIMIT = 100;
export const MAX_PULL_LIMIT = 500;

/** A service note (PLAN §7 `ServiceRecord`): maintenance done on a vehicle. Synced only. */
export const serviceNoteSchema = z.strictObject({
  vehicleId: uuidSchema,
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), "invalid date"),
  odometerKm: z.number().int().min(0).max(5_000_000).nullable().default(null),
  title: z.string().trim().min(1).max(120),
  notes: z.string().max(4000).nullable().default(null),
  costMnt: z.number().int().min(0).max(1_000_000_000_000).nullable().default(null),
});

export const pushChangeSchema = z.strictObject({
  kind: z.enum(RECORD_KINDS),
  id: uuidSchema,
  /** Version the client's copy is based on; null when the record was created on the client. */
  baseVersion: versionSchema.nullable(),
  deleted: z.boolean().default(false),
  /** Record content (per kind). Vehicles: absent fields keep their value. Required unless deleted. */
  data: z.unknown().optional(),
});
export const pushRequestSchema = z.strictObject({
  changes: z.array(pushChangeSchema).max(MAX_PUSH_CHANGES),
});
export type PushChange = z.infer<typeof pushChangeSchema>;

export const pullQuerySchema = z.strictObject({
  cursor: z
    .string()
    .regex(/^(0|[1-9]\d{0,15})$/)
    .default("0"),
  limit: z.coerce.number().int().min(1).max(MAX_PULL_LIMIT).default(DEFAULT_PULL_LIMIT),
});

/** A record as sent to clients. Vehicle data never includes the VIN hash. */
export interface SyncRecord {
  kind: RecordKind;
  id: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  deleted: boolean;
  data: unknown;
}

export type PushResult =
  | { kind: RecordKind; id: string; status: "applied" | "unchanged"; version: number }
  | {
      kind: RecordKind;
      id: string;
      status: "conflict";
      reason: ConflictReason | "duplicate_vin";
      current: SyncRecord | null;
    }
  | {
      kind: RecordKind;
      id: string;
      status: "rejected";
      reason: "invalid_data" | "unknown_vehicle" | "too_large";
    };

export interface PullResult {
  changes: SyncRecord[];
  /** Pass back as `cursor` on the next pull. Opaque to clients. */
  cursor: string;
  hasMore: boolean;
}

export interface SyncServiceDeps {
  store: RecordStore;
  records: RecordRepository;
  shareLinks: ShareLinkRepository;
  keys: ServerKeys;
  clock: Clock;
  logger: Logger;
}

export function toSyncRecord(record: StoredRecord): SyncRecord {
  let data: unknown = record.data;
  if (record.kind === "vehicle" && record.data) {
    data = vehicleSyncData(record.data as RecordDataMap["vehicle"]);
  }
  return {
    kind: record.kind,
    id: record.id,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deleted: record.deleted,
    data: record.deleted ? null : data,
  };
}

/** Processing order inside one push, so a new vehicle exists before reports/notes that point at it. */
const KIND_ORDER: Record<RecordKind, number> = { vehicle: 0, report: 1, serviceNote: 2 };

/**
 * Offline-first sync of the signed-in user's vehicles, reports and service notes.
 * - pull: every change (including tombstones) after a cursor, in change order.
 * - push: per-record optimistic concurrency. A stale `baseVersion` returns a conflict with the server's
 *   record; the server never overwrites a newer version. Re-pushing identical content is a no-op, so a
 *   retried push is idempotent.
 * Everything is keyed by the authenticated user id; ids from other users are simply invisible.
 */
export class SyncService {
  constructor(private readonly deps: SyncServiceDeps) {}

  async pull(userId: string, query: z.infer<typeof pullQuerySchema>): Promise<PullResult> {
    const after = Number(query.cursor);
    const records = await this.deps.records.changesSince(userId, after, query.limit + 1);
    const page = records.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      changes: page.map(toSyncRecord),
      cursor: String(last ? last.seq : after),
      hasMore: records.length > query.limit,
    };
  }

  async push(userId: string, changes: PushChange[]): Promise<{ results: PushResult[] }> {
    const seen = new Set<string>();
    for (const c of changes) {
      const key = `${c.kind}:${c.id}`;
      if (seen.has(key)) throw badRequest("duplicate_change", "a record may appear only once per push");
      seen.add(key);
      if (!c.deleted && c.data === undefined) throw badRequest("missing_data");
    }
    const order = changes
      .map((c, i) => ({ c, i }))
      .sort((a, b) => KIND_ORDER[a.c.kind] - KIND_ORDER[b.c.kind] || a.i - b.i);
    const results: PushResult[] = new Array<PushResult>(changes.length);
    let applied = 0;
    let conflicts = 0;
    for (const { c, i } of order) {
      const result = await this.apply(userId, c);
      if (result.status === "applied") applied += 1;
      if (result.status === "conflict") conflicts += 1;
      results[i] = result;
    }
    this.deps.logger.info("sync push", { userId, changes: changes.length, applied, conflicts });
    return { results };
  }

  private async apply(userId: string, c: PushChange): Promise<PushResult> {
    switch (c.kind) {
      case "vehicle":
        return this.applyVehicle(userId, c);
      case "report":
        return this.applyReport(userId, c);
      case "serviceNote":
        return this.applyServiceNote(userId, c);
    }
  }

  private async applyVehicle(userId: string, c: PushChange): Promise<PushResult> {
    const { store, keys } = this.deps;
    if (c.deleted) return this.finish(c, await store.write(userId, "vehicle", c.id, c.baseVersion, null));
    const fields = vehicleFieldsSchema.safeParse(c.data);
    if (!fields.success) return rejected(c, "invalid_data");
    const current = await store.get(userId, "vehicle", c.id);
    const data =
      current?.data && !current.deleted
        ? mergeVehicle(current.data, fields.data, keys)
        : newVehicleData(fields.data, keys);
    if (data.vinHash !== null) {
      const others = await store.list(userId, "vehicle");
      if (others.some((v) => v.id !== c.id && v.data?.vinHash === data.vinHash)) {
        return { kind: c.kind, id: c.id, status: "conflict", reason: "duplicate_vin", current: null };
      }
    }
    return this.finish(c, await store.write(userId, "vehicle", c.id, c.baseVersion, data));
  }

  private async applyReport(userId: string, c: PushChange): Promise<PushResult> {
    const { store } = this.deps;
    if (c.deleted) {
      const result = await store.write(userId, "report", c.id, c.baseVersion, null);
      if (result.status === "applied") {
        await this.deps.shareLinks.revokeAllForReport(userId, c.id, this.deps.clock.now());
      }
      return this.finish(c, result);
    }
    const input = reportInputSchema.safeParse(c.data);
    if (!input.success) return rejected(c, "invalid_data");
    let data: ReportData;
    try {
      data = toReportData(input.data, this.deps.logger);
    } catch (err) {
      if (err instanceof ApiError && err.status === 413) return rejected(c, "too_large");
      throw err;
    }
    if (!(await this.liveVehicle(userId, data.vehicleId))) return rejected(c, "unknown_vehicle");
    return this.finish(c, await store.write(userId, "report", c.id, c.baseVersion, data));
  }

  private async applyServiceNote(userId: string, c: PushChange): Promise<PushResult> {
    const { store } = this.deps;
    if (c.deleted) return this.finish(c, await store.write(userId, "serviceNote", c.id, c.baseVersion, null));
    const input = serviceNoteSchema.safeParse(c.data);
    if (!input.success) return rejected(c, "invalid_data");
    if (!(await this.liveVehicle(userId, input.data.vehicleId))) return rejected(c, "unknown_vehicle");
    // Free text: VIN- and chassis-shaped tokens are masked before storing.
    const data = { ...input.data, title: scrubText(input.data.title), notes: scrubText(input.data.notes) };
    return this.finish(c, await store.write(userId, "serviceNote", c.id, c.baseVersion, data));
  }

  private async liveVehicle(userId: string, vehicleId: string | null): Promise<boolean> {
    if (vehicleId === null) return true;
    const v = await this.deps.store.get(userId, "vehicle", vehicleId);
    return v !== null && !v.deleted;
  }

  private finish<K extends RecordKind>(c: PushChange, result: WriteResult<K>): PushResult {
    if (result.status === "conflict") {
      return {
        kind: c.kind,
        id: c.id,
        status: "conflict",
        reason: result.reason,
        current: result.current ? toSyncRecord(result.current) : null,
      };
    }
    return { kind: c.kind, id: c.id, status: result.status, version: result.record.version };
  }
}

function rejected(c: PushChange, reason: "invalid_data" | "unknown_vehicle" | "too_large"): PushResult {
  return { kind: c.kind, id: c.id, status: "rejected", reason };
}
