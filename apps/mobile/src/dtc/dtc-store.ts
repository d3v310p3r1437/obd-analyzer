// Trouble-code reading and the list view model (logic only; screens subscribe).

import {
  describeEcu,
  type AllDtcs,
  type ClearDtcsOptions,
  type ClearDtcsOutcome,
  type ClearDtcsRefusal,
  type ClearResult,
  type DtcKind,
  type FreezeFrame,
  type StepError,
} from "@obda/core";
import type { DtcKb, LocalizedText } from "@obda/dtc-kb";
import { createStore } from "zustand";

export interface DtcReader {
  readAllDtcs(): Promise<AllDtcs & { errors: StepError[] }>;
  readFreezeFrame(): Promise<FreezeFrame[]>;
}

/** Core DiagnosticSession.clearDtcs; it performs every safety check itself. */
export interface DtcClearer {
  clearDtcs(opts: ClearDtcsOptions): Promise<ClearDtcsOutcome>;
}

export interface DtcItem {
  code: string;
  known: boolean;
  title: LocalizedText | null;
  severity: number | null;
  driveOk: "yes" | "caution" | "no" | null;
  professionalRequired: boolean;
  draft: boolean;
}

export interface DtcEcuGroup {
  ecu: string;
  role: "engine" | "transmission" | null;
  items: DtcItem[];
}

export interface DtcSection {
  kind: DtcKind;
  count: number;
  worstSeverity: number | null;
  ecus: DtcEcuGroup[];
}

export function localized(text: LocalizedText, language: string): string {
  return language === "en" && text.en ? text.en : text.mn;
}

const KIND_ORDER: DtcKind[] = ["stored", "pending", "permanent"];

function toItem(code: string, kb: DtcKb, make?: string): DtcItem {
  const r = kb.lookup(code, make ? { make } : {});
  if (!r.known) {
    return {
      code,
      known: false,
      title: null,
      severity: null,
      driveOk: null,
      professionalRequired: false,
      draft: false,
    };
  }
  return {
    code,
    known: true,
    title: r.title,
    severity: r.severity,
    driveOk: r.drive_ok,
    professionalRequired: r.professional_required === true,
    draft: r.review.status === "draft",
  };
}

/** Sections (stored/pending/permanent) with ECU groups; most severe codes first, unknown last. */
export function buildDtcSections(dtcs: AllDtcs, kb: DtcKb, make?: string): DtcSection[] {
  const sections: DtcSection[] = [];
  for (const kind of KIND_ORDER) {
    const ecus = dtcs[kind]
      .filter((g) => g.dtcs.length > 0)
      .map((g) => ({
        ecu: g.ecu,
        role: describeEcu(g.ecu).typicalRole,
        items: g.dtcs
          .map((c) => toItem(c, kb, make))
          .sort((a, b) => (b.severity ?? -1) - (a.severity ?? -1) || a.code.localeCompare(b.code)),
      }));
    if (ecus.length === 0) continue;
    const severities = ecus
      .flatMap((e) => e.items.map((i) => i.severity))
      .filter((s): s is number => s !== null);
    sections.push({
      kind,
      count: ecus.reduce((n, e) => n + e.items.length, 0),
      worstSeverity: severities.length ? Math.max(...severities) : null,
      ecus,
    });
  }
  return sections;
}

export interface DtcState {
  status: "idle" | "reading" | "done" | "error";
  error: "not_connected" | "read_failed" | null;
  sections: DtcSection[];
  freezeFrames: FreezeFrame[];
  readAt: number | null;
  clearStatus: "idle" | "clearing" | "done" | "refused" | "error";
  clearRefusal: ClearDtcsRefusal | null;
  clearResults: ClearResult[];
  read(): Promise<void>;
  /** Clears DTCs after the user's confirmation; core enforces the safety preconditions. */
  clear(opts: { userConfirmed: boolean }): Promise<void>;
  resetClear(): void;
  freezeFramesFor(code: string): FreezeFrame[];
  reset(): void;
}

export interface DtcDeps {
  /** Null when no adapter/vehicle is connected. */
  getReader(): DtcReader | null;
  kb: DtcKb;
  getMake?(): string | undefined;
  now?(): number;
  /** Null when not connected. */
  getClearer?(): { clearer: DtcClearer; isSimulator: boolean } | null;
  /** Build flag EXPO_PUBLIC_OBDA_LIVE=1 (CLAUDE.md hard rule 1). Default false. */
  liveWritesEnabled?: boolean;
}

export function createDtcStore(deps: DtcDeps) {
  const initialClear = { clearStatus: "idle" as const, clearRefusal: null, clearResults: [] };
  const initial = {
    status: "idle" as const,
    error: null,
    sections: [],
    freezeFrames: [],
    readAt: null,
    ...initialClear,
  };
  return createStore<DtcState>()((set, get) => ({
    ...initial,
    async read() {
      const reader = deps.getReader();
      if (!reader) {
        set({ status: "error", error: "not_connected" });
        return;
      }
      set({ status: "reading", error: null });
      let dtcs: AllDtcs;
      try {
        dtcs = await reader.readAllDtcs();
      } catch {
        set({ status: "error", error: "read_failed" });
        return;
      }
      // Freeze frames are a bonus: a failure here must not hide the codes.
      const freezeFrames = await reader.readFreezeFrame().catch(() => []);
      set({
        status: "done",
        sections: buildDtcSections(dtcs, deps.kb, deps.getMake?.()),
        freezeFrames,
        readAt: (deps.now ?? Date.now)(),
      });
    },
    async clear({ userConfirmed }) {
      const target = deps.getClearer?.();
      if (!target) {
        set({ clearStatus: "error", clearRefusal: null, clearResults: [] });
        return;
      }
      set({ clearStatus: "clearing", clearRefusal: null, clearResults: [] });
      let outcome: ClearDtcsOutcome;
      try {
        outcome = await target.clearer.clearDtcs({
          userConfirmed,
          liveWritesEnabled: deps.liveWritesEnabled ?? false,
          isSimulator: target.isSimulator,
        });
      } catch {
        set({ clearStatus: "error" });
        return;
      }
      if (!outcome.ok) {
        set({ clearStatus: "refused", clearRefusal: outcome.reason });
        return;
      }
      set({ clearStatus: "done", clearResults: outcome.results });
      await get().read();
    },
    resetClear() {
      set(initialClear);
    },
    freezeFramesFor(code) {
      return get().freezeFrames.filter((f) => f.dtc === code);
    },
    reset() {
      set(initial);
    },
  }));
}
