// Reports made on this phone (P2-05 follow-up): every PDF report is also kept here so it can be opened
// and shared again later without reading the car a second time.
//
// - Kept in the app's own storage (SQLite on the phone, localStorage on the web). Like the saved garage it
//   holds the full VIN when the car gave one; that never leaves the device unless the user turns on
//   "full VIN" for one PDF, and it is never logged (CLAUDE.md rule 6).
// - At most MAX_SAVED_REPORTS, newest first; the oldest one goes when a new one comes in.
// - A report whose saved form no longer reads (older build, damaged storage) is dropped on load, the others
//   stay.

import { z } from "zod";
import { createStore } from "zustand";
import type { SyncStorage } from "../garage-sync/garage-sync";
import { newVehicleId } from "../store/garage";
import type { ReportModel } from "./report-model";

/** Reports kept on the phone; the oldest one goes when a new one comes in. */
export const MAX_SAVED_REPORTS = 30;
/** Deleted report ids remembered until the sync has removed them from the server too. */
export const MAX_DELETED_IDS = 200;

export interface SavedReport {
  id: string;
  /** When it was saved here (the report's own time is `model.generatedAt`). */
  savedAt: number;
  /** The garage vehicle it was read from, if one was chosen at the time. */
  vehicleId: string | null;
  model: ReportModel;
}

export type ReportHistoryError = "share_failed";

export interface ReportHistoryState {
  /** Newest first. */
  reports: SavedReport[];
  /**
   * Reports the user deleted here, for the sync to delete on the server (./report-sync.ts). Reports that
   * drop off the end of the list because of MAX_SAVED_REPORTS are not in it: they stay on the server.
   */
  deletedIds: string[];
  hydrated: boolean;
  /** The report being turned into a PDF again, if any. */
  sharingId: string | null;
  error: ReportHistoryError | null;
  /** Reads the saved list; safe to call more than once. */
  hydrate(): Promise<void>;
  /** Saves a new report and returns its id. */
  add(model: ReportModel, vehicleId: string | null): Promise<string>;
  remove(id: string): Promise<void>;
  /** Makes the PDF again from the saved report and opens the share sheet. */
  share(id: string, opts: { includeFullVin: boolean }): Promise<void>;
  /** The sync's changes from the server: reports to add (if not here yet) and reports to drop. */
  applyRemote(add: SavedReport[], removeIds: string[]): Promise<void>;
  /** The sync has handled these deletions. */
  forgetDeleted(ids: string[]): Promise<void>;
  /** Removes every saved report from this device, deletions to sync included (web sign-out). */
  wipe(): Promise<void>;
}

export interface ReportHistoryDeps {
  storage: SyncStorage;
  /** Saved report -> PDF file URI (render-html + expo-print in the app). */
  print(model: ReportModel, opts: { includeFullVin: boolean }): Promise<string>;
  share(uri: string): Promise<void>;
  now?(): number;
  newId?(): string;
  max?: number;
}

const nullableString = z.string().nullable();
const nullableInt = z.number().int().nullable();

/**
 * The fields the list and the PDF depend on. The rest of the model (sections, KB details, freeze frames)
 * was written by this app and is kept as it was saved.
 */
const modelSchema = z
  .object({
    generatedAt: z.number().int(),
    vehicleName: nullableString,
    vin: z.object({ full: z.string().max(40), masked: z.string().max(40) }).nullable(),
    adapter: nullableString,
    protocol: nullableString,
    summary: z.object({
      totalCodes: z.number().int().min(0),
      worstSeverity: nullableInt,
      mil: z.boolean().nullable(),
      reportedDtcCount: nullableInt,
    }),
    sections: z.array(z.unknown()),
    details: z.record(z.string(), z.unknown()),
    freezeFrames: z.array(z.unknown()),
    readiness: z.unknown(),
    recentClear: z.object({ verdict: z.string() }).passthrough(),
    prePurchase: z.unknown(),
  })
  .passthrough();

const savedReportSchema = z.object({
  id: z.string().min(1).max(64),
  savedAt: z.number().int(),
  vehicleId: z.string().max(64).nullable(),
  model: modelSchema,
});

const savedSchema = z.object({
  v: z.literal(1),
  reports: z.array(z.unknown()),
  deletedIds: z.array(z.string().max(64)).max(MAX_DELETED_IDS).optional(),
});

/**
 * Reads a report model saved by this app, or uploaded by it and pulled back (./report-sync.ts). The checked
 * fields match ReportModel; the unchecked rest was written by this app from a ReportModel.
 */
export function parseReportModel(value: unknown): ReportModel | null {
  const r = modelSchema.safeParse(value);
  return r.success ? (r.data as unknown as ReportModel) : null;
}

const newestFirst = (a: SavedReport, b: SavedReport) => b.savedAt - a.savedAt;

function readSaved(raw: string | null, max: number): { reports: SavedReport[]; deletedIds: string[] } {
  const empty = { reports: [], deletedIds: [] };
  if (raw === null) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  const saved = savedSchema.safeParse(parsed);
  if (!saved.success) return empty;
  const reports: SavedReport[] = [];
  for (const item of saved.data.reports) {
    const r = savedReportSchema.safeParse(item);
    const model = r.success ? parseReportModel(r.data.model) : null;
    if (r.success && model) reports.push({ ...r.data, model });
  }
  return { reports: reports.sort(newestFirst).slice(0, max), deletedIds: saved.data.deletedIds ?? [] };
}

export function createReportHistory(deps: ReportHistoryDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => newVehicleId());
  const max = deps.max ?? MAX_SAVED_REPORTS;
  let hydrating: Promise<void> | null = null;

  return createStore<ReportHistoryState>()((set, get) => {
    const persist = async () => {
      try {
        const { reports, deletedIds } = get();
        await deps.storage.save(JSON.stringify({ v: 1, reports, deletedIds }));
      } catch {
        // Kept in memory for this run; saved again with the next change.
      }
    };

    return {
      reports: [],
      deletedIds: [],
      hydrated: false,
      sharingId: null,
      error: null,

      hydrate() {
        return (hydrating ??= (async () => {
          const raw = await deps.storage.load().catch(() => null);
          set({ ...readSaved(raw, max), hydrated: true });
        })());
      },

      async add(model, vehicleId) {
        await get().hydrate();
        const report: SavedReport = { id: newId(), savedAt: now(), vehicleId, model };
        set((s) => ({ reports: [report, ...s.reports].slice(0, max) }));
        await persist();
        return report.id;
      },

      async remove(id) {
        await get().hydrate();
        if (!get().reports.some((r) => r.id === id)) return;
        set((s) => ({
          reports: s.reports.filter((r) => r.id !== id),
          deletedIds: [...s.deletedIds.filter((d) => d !== id), id].slice(-MAX_DELETED_IDS),
        }));
        await persist();
      },

      async applyRemote(add, removeIds) {
        await get().hydrate();
        const gone = new Set(removeIds);
        const { reports, deletedIds } = get();
        const known = new Set(reports.map((r) => r.id));
        const deleted = new Set(deletedIds);
        const fresh = add.filter((r) => !known.has(r.id) && !deleted.has(r.id) && !gone.has(r.id));
        const next = [...reports.filter((r) => !gone.has(r.id)), ...fresh].sort(newestFirst).slice(0, max);
        if (next.length === reports.length && next.every((r, i) => r === reports[i])) return;
        set({ reports: next });
        await persist();
      },

      async forgetDeleted(ids) {
        await get().hydrate();
        const done = new Set(ids);
        if (!get().deletedIds.some((d) => done.has(d))) return;
        set((s) => ({ deletedIds: s.deletedIds.filter((d) => !done.has(d)) }));
        await persist();
      },

      async wipe() {
        await get().hydrate();
        set({ reports: [], deletedIds: [], sharingId: null, error: null });
        await persist();
      },

      async share(id, { includeFullVin }) {
        const report = get().reports.find((r) => r.id === id);
        if (!report || get().sharingId !== null) return;
        set({ sharingId: id, error: null });
        try {
          const uri = await deps.print(report.model, { includeFullVin });
          await deps.share(uri);
          set({ sharingId: null });
        } catch {
          set({ sharingId: null, error: "share_failed" });
        }
      },
    };
  });
}
