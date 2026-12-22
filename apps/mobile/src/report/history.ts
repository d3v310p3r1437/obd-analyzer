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

const savedSchema = z.object({ v: z.literal(1), reports: z.array(z.unknown()) });

function readSaved(raw: string | null, max: number): SavedReport[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const saved = savedSchema.safeParse(parsed);
  if (!saved.success) return [];
  const reports: SavedReport[] = [];
  for (const item of saved.data.reports) {
    const r = savedReportSchema.safeParse(item);
    // The checked fields match ReportModel; the unchecked rest was saved by this app from a ReportModel.
    if (r.success) reports.push(r.data as unknown as SavedReport);
  }
  return reports.sort((a, b) => b.savedAt - a.savedAt).slice(0, max);
}

export function createReportHistory(deps: ReportHistoryDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => newVehicleId());
  const max = deps.max ?? MAX_SAVED_REPORTS;
  let hydrating: Promise<void> | null = null;

  return createStore<ReportHistoryState>()((set, get) => {
    const persist = async () => {
      try {
        await deps.storage.save(JSON.stringify({ v: 1, reports: get().reports }));
      } catch {
        // Kept in memory for this run; saved again with the next change.
      }
    };

    return {
      reports: [],
      hydrated: false,
      sharingId: null,
      error: null,

      hydrate() {
        return (hydrating ??= (async () => {
          const raw = await deps.storage.load().catch(() => null);
          set({ reports: readSaved(raw, max), hydrated: true });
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
        set((s) => ({ reports: s.reports.filter((r) => r.id !== id) }));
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
