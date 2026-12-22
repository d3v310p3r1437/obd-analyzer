// Reports made on this phone (./history.ts) kept in the signed-in account too, through `/v1/sync` (kind
// "report"), so they come back on a new phone or on the web.
//
// - Reports are never edited: one is uploaded once and deleted once. A report deleted here is deleted on
//   the server (and its share links are revoked there); one deleted elsewhere leaves this phone too.
//   Reports that only drop off the end of the phone's list (MAX_SAVED_REPORTS) stay on the server.
// - What goes up is the report as the app built it, with the full VIN taken out: only the masked VIN
//   travels (CLAUDE.md rule 6). The server masks any VIN-like text again.
// - A report waits while the garage vehicle it belongs to is not on the server yet; a vehicle that is no
//   longer in the garage is left out (the report goes without one).
// - Like the garage, the reports are tied to the first account they sync with. Another account signed in
//   on this phone gets status `other_account` and nothing is pulled or pushed.
// - The user can turn it off (settings `reportSync`); reports then stay on the phone only.
// - A report the server refuses (too large, invalid) stays on the phone and is not sent again.
// - Nothing here logs names, VINs or ids.

import { z } from "zod";
import { createStore, type StoreApi } from "zustand";
import type { ReportPushChange, ReportSyncInput, SyncApi } from "../api/endpoints";
import type { PushResult, SyncRecord } from "../api/schemas";
import type { SyncStorage } from "../garage-sync/garage-sync";
import { type LoadError, loadErrorOf } from "../telematics/devices-store";
import { type ReportHistoryState, type SavedReport, parseReportModel } from "./history";
import type { ReportModel } from "./report-model";

export const PULL_PAGE = 200;
export const MAX_PULL_PAGES = 50;
/** Changes per push at most (the server takes 100). */
export const PUSH_BATCH = 20;
/** Request body budget per push; the server refuses bodies over 512 KiB. */
export const PUSH_BUDGET_BYTES = 400 * 1024;
/** The server's limit for one report's content. */
export const MAX_CONTENT_BYTES = 256 * 1024;

export type ReportSyncStatus = "idle" | "syncing" | "error" | "signed_out" | "other_account" | "off";
export type LocalOnlyReason = "too_large" | "invalid_data" | "refused";

export interface ReportSyncState {
  status: ReportSyncStatus;
  error: LoadError | null;
  lastSyncedAt: number | null;
  /** Reports and deletions not on the server yet. */
  pending: number;
  /** Reports the server would not take; they stay on this phone. */
  localOnly: Record<string, LocalOnlyReason>;
  hydrate(): Promise<void>;
  /** Pulls and pushes once (a call during a sync waits for it and then runs again). */
  sync(): Promise<void>;
  /** Forgets what the sync remembered on this device (web sign-out); the server copy stays. */
  wipe(): Promise<void>;
}

/** Where a report's garage vehicle stands with the garage sync. */
export type VehicleOnServer = { ready: true; id: string | null } | { ready: false };

export interface ReportSyncDeps {
  api: SyncApi;
  history: StoreApi<ReportHistoryState>;
  storage: SyncStorage;
  /** The signed-in user's id, or null when signed out. */
  userId(): string | null;
  /** The user's setting; off keeps reports on the phone only. */
  enabled(): boolean;
  vehicleFor(localVehicleId: string | null): VehicleOnServer;
  now?(): number;
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const savedSchema = z.object({
  v: z.literal(1),
  userId: z.string().max(64).nullable(),
  cursor: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  versions: z.record(uuid, z.number().int().min(1)),
  localOnly: z.record(uuid, z.enum(["too_large", "invalid_data", "refused"])),
  lastSyncedAt: z.number().int().nullable(),
});
type Saved = z.infer<typeof savedSchema>;

/** Report data in pulled records (apps/backend `ReportData`). */
const remoteReportSchema = z.object({
  vehicleId: uuid.nullable(),
  generatedAt: z.number().int(),
  vinMasked: z.string().max(20).nullable(),
  content: z.unknown(),
});

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** The upload form of a saved report: the full VIN never leaves the phone. */
export function reportSyncInput(report: SavedReport, vehicleId: string | null): ReportSyncInput {
  const { model } = report;
  const title = model.vehicleName?.trim().slice(0, 120) || null;
  return {
    vehicleId,
    generatedAt: model.generatedAt,
    title,
    vinMasked: model.vin?.masked ?? null,
    summary: model.summary,
    content: { ...model, vin: null },
  };
}

/** A pulled report back as a saved one; the PDF shows the masked VIN where the original had the full one. */
export function savedFromRecord(record: SyncRecord): SavedReport | null {
  const data = remoteReportSchema.safeParse(record.data);
  if (!data.success || typeof data.data.content !== "object" || data.data.content === null) return null;
  const { vinMasked } = data.data;
  const model: ReportModel | null = parseReportModel({
    ...data.data.content,
    generatedAt: data.data.generatedAt,
    vin: vinMasked ? { full: vinMasked, masked: vinMasked } : null,
  });
  if (!model) return null;
  return { id: record.id, savedAt: record.createdAt, vehicleId: data.data.vehicleId, model };
}

export function createReportSync(deps: ReportSyncDeps) {
  const now = deps.now ?? Date.now;
  const history = deps.history;
  let boundUserId: string | null = null;
  let cursor = "0";
  let versions = new Map<string, number>();
  let hydrating: Promise<void> | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  return createStore<ReportSyncState>()((set, get) => {
    const snapshot = (): Saved => ({
      v: 1,
      userId: boundUserId,
      cursor,
      versions: Object.fromEntries(versions),
      localOnly: get().localOnly,
      lastSyncedAt: get().lastSyncedAt,
    });

    const save = async () => {
      try {
        await deps.storage.save(JSON.stringify(snapshot()));
      } catch {
        // Kept in memory; saved again after the next sync.
      }
    };

    const countPending = () => {
      const { reports, deletedIds } = history.getState();
      const { localOnly } = get();
      const uploads = reports.filter(
        (r) => !versions.has(r.id) && !(r.id in localOnly) && uuid.safeParse(r.id).success,
      );
      return uploads.length + deletedIds.filter((id) => versions.has(id)).length;
    };

    const pull = async () => {
      for (let page = 0; page < MAX_PULL_PAGES; page++) {
        const result = await deps.api.pull(cursor, PULL_PAGE);
        const add: SavedReport[] = [];
        const remove: string[] = [];
        for (const record of result.changes) {
          if (record.kind !== "report") continue;
          if (record.deleted) {
            versions.delete(record.id);
            remove.push(record.id);
            continue;
          }
          versions.set(record.id, record.version);
          const saved = savedFromRecord(record);
          if (saved) add.push(saved);
        }
        await history.getState().applyRemote(add, remove);
        cursor = result.cursor;
        if (!result.hasMore) return;
      }
    };

    /** Changes for this round; marks reports that cannot go as local-only. */
    const changes = (): { list: ReportPushChange[]; forget: string[] } => {
      const { reports, deletedIds } = history.getState();
      const list: ReportPushChange[] = [];
      const forget: string[] = [];
      for (const id of deletedIds) {
        const version = versions.get(id);
        if (version === undefined)
          forget.push(id); // never reached the server
        else list.push({ kind: "report", id, baseVersion: version, deleted: true });
      }
      const localOnly = { ...get().localOnly };
      for (const report of reports) {
        if (versions.has(report.id) || report.id in localOnly || !uuid.safeParse(report.id).success) continue;
        const vehicle = deps.vehicleFor(report.vehicleId);
        if (!vehicle.ready) continue; // its vehicle reaches the server first
        const data = reportSyncInput(report, vehicle.id);
        if (byteLength(JSON.stringify(data.content)) > MAX_CONTENT_BYTES) {
          localOnly[report.id] = "too_large";
          continue;
        }
        list.push({ kind: "report", id: report.id, baseVersion: null, deleted: false, data });
      }
      set({ localOnly });
      return { list, forget };
    };

    const batches = (list: ReportPushChange[]): ReportPushChange[][] => {
      const out: ReportPushChange[][] = [];
      let batch: ReportPushChange[] = [];
      let bytes = 0;
      for (const change of list) {
        const size = byteLength(JSON.stringify(change));
        if (batch.length > 0 && (batch.length >= PUSH_BATCH || bytes + size > PUSH_BUDGET_BYTES)) {
          out.push(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(change);
        bytes += size;
      }
      if (batch.length > 0) out.push(batch);
      return out;
    };

    const applyResult = (
      change: ReportPushChange,
      result: PushResult | undefined,
      done: { forget: string[]; remove: string[]; localOnly: Record<string, LocalOnlyReason> },
    ) => {
      if (!result) return;
      if ((result.status === "applied" || result.status === "unchanged") && result.version !== undefined) {
        if (change.deleted) {
          versions.delete(change.id);
          done.forget.push(change.id);
        } else versions.set(change.id, result.version);
        return;
      }
      if (result.status === "conflict") {
        const current = result.current ?? null;
        if (change.deleted) {
          // Changed on the server since: try again with its version; already gone: nothing left to do.
          if (current && !current.deleted) versions.set(change.id, current.version);
          else {
            versions.delete(change.id);
            done.forget.push(change.id);
          }
          return;
        }
        // The id is already on the server (an earlier push whose answer was lost), or was deleted there.
        if (current && !current.deleted) versions.set(change.id, current.version);
        else if (current?.deleted) done.remove.push(change.id);
        return;
      }
      if (result.status === "rejected") {
        if (change.deleted) {
          done.forget.push(change.id);
          return;
        }
        if (result.reason === "unknown_vehicle") return; // tried again once the vehicle is there
        done.localOnly[change.id] =
          result.reason === "too_large"
            ? "too_large"
            : result.reason === "invalid_data"
              ? "invalid_data"
              : "refused";
      }
    };

    const push = async () => {
      const { list, forget } = changes();
      const done = { forget: [...forget], remove: [] as string[], localOnly: { ...get().localOnly } };
      for (const batch of batches(list)) {
        const results = await deps.api.push(batch);
        batch.forEach((change, i) => applyResult(change, results[i], done));
      }
      set({ localOnly: done.localOnly });
      await history.getState().forgetDeleted(done.forget);
      if (done.remove.length > 0) await history.getState().applyRemote([], done.remove);
    };

    const runOnce = async () => {
      await get().hydrate();
      await history.getState().hydrate();
      if (!deps.enabled()) return set({ status: "off", error: null, pending: countPending() });
      const userId = deps.userId();
      if (userId === null) return set({ status: "signed_out", error: null, pending: countPending() });
      if (boundUserId !== null && boundUserId !== userId) {
        return set({ status: "other_account", error: null, pending: countPending() });
      }
      set({ status: "syncing", error: null });
      try {
        await pull();
        await push();
        boundUserId = userId;
        set({ status: "idle", lastSyncedAt: now(), pending: countPending() });
      } catch (err) {
        set({ status: "error", error: loadErrorOf(err), pending: countPending() });
      } finally {
        await save();
      }
    };

    return {
      status: "idle",
      error: null,
      lastSyncedAt: null,
      pending: 0,
      localOnly: {},

      hydrate() {
        return (hydrating ??= (async () => {
          const raw = await deps.storage.load().catch(() => null);
          const saved = savedSchema.safeParse(parseJson(raw));
          if (saved.success) {
            boundUserId = saved.data.userId;
            cursor = saved.data.cursor;
            versions = new Map(Object.entries(saved.data.versions));
            set({ localOnly: saved.data.localOnly, lastSyncedAt: saved.data.lastSyncedAt });
          }
        })());
      },

      async sync() {
        if (running) {
          again = true;
          return running;
        }
        running = (async () => {
          do {
            again = false;
            await runOnce();
          } while (again);
        })();
        try {
          await running;
        } finally {
          running = null;
        }
      },

      async wipe() {
        await get().hydrate();
        if (running) await running.catch(() => undefined);
        boundUserId = null;
        cursor = "0";
        versions = new Map();
        set({ status: "signed_out", error: null, lastSyncedAt: null, pending: 0, localOnly: {} });
        await save();
      },
    };
  });
}
