// Engineer mode (P2-09): recording list + replay, CSV export, offline QR snapshot.
// Every action is gated on the engineer-mode setting; switching it off clears the state.

import { createStore } from "zustand";
import type { Series } from "../live/live-store";
import type { RecordingLibrary, RecordingSummary } from "../live/sqlite-library";
import { buildCsv, csvFileName, seriesToSamples, type CsvColumnInfo } from "./csv";
import {
  advanceClock,
  buildReplay,
  initialClock,
  pauseClock,
  playClock,
  seekClock,
  seriesAt,
  setClockSpeed,
  type Replay,
  type ReplayClock,
} from "./replay";
import {
  buildSharePayload,
  decodeSharePayload,
  encodeSharePayload,
  type ShareInput,
  type SharePayload,
} from "./share-payload";

export type EngineeringError =
  | "disabled"
  | "load_failed"
  | "not_found"
  | "delete_failed"
  | "export_failed"
  | "no_data"
  | "recording_active"
  | "qr_failed";

export interface EngineeringDeps {
  /** Settings → engineer mode. */
  isEnabled(): boolean;
  library: RecordingLibrary;
  /** Unit of a PID field (recordings store values without units). */
  unitOf(pid: number, field: string): string;
  /** Column name and unit for CSV headers, in the user's language. */
  describe(pid: number, field: string): CsvColumnInfo;
  /** Writes the text to a cache file and opens the share sheet. */
  shareCsv(fileName: string, csv: string): Promise<void>;
  getLiveSeries(): Record<string, Series>;
  /** The recording being written right now, if any. */
  getActiveRecordingId(): number | null;
  getShareInput(): ShareInput;
  now?(): number;
}

export interface EngineeringState {
  recordings: RecordingSummary[];
  listStatus: "idle" | "loading" | "done" | "error";
  replay: { summary: RecordingSummary; data: Replay } | null;
  clock: ReplayClock;
  exportStatus: "idle" | "exporting" | "done" | "error";
  qrText: string | null;
  qrPayload: SharePayload | null;
  error: EngineeringError | null;
  loadRecordings(): Promise<void>;
  openReplay(id: number): Promise<void>;
  closeReplay(): void;
  play(): void;
  pause(): void;
  seek(positionMs: number): void;
  setSpeed(speed: number): void;
  /** Called by the screen's timer while playing. */
  tick(): void;
  /** Chart data at the current replay position. */
  replaySeries(): Record<string, Series>;
  exportRecording(id: number): Promise<void>;
  exportLive(): Promise<void>;
  deleteRecording(id: number): Promise<void>;
  buildQr(): void;
  clearError(): void;
  onEngineerModeChanged(enabled: boolean): void;
}

export function createEngineeringStore(deps: EngineeringDeps) {
  const now = deps.now ?? Date.now;
  const initial = {
    recordings: [] as RecordingSummary[],
    listStatus: "idle" as const,
    replay: null,
    clock: initialClock(),
    exportStatus: "idle" as const,
    qrText: null,
    qrPayload: null,
    error: null,
  };

  return createStore<EngineeringState>()((set, get) => {
    /** False (and error "disabled") when engineer mode is off. */
    const allowed = (): boolean => {
      if (deps.isEnabled()) return true;
      set({ error: "disabled" });
      return false;
    };
    const duration = () => get().replay?.data.durationMs ?? 0;
    const isActive = (id: number) => deps.getActiveRecordingId() === id;

    const share = async (fileName: string, csv: string) => {
      set({ exportStatus: "exporting", error: null });
      try {
        await deps.shareCsv(fileName, csv);
        set({ exportStatus: "done" });
      } catch {
        set({ exportStatus: "error", error: "export_failed" });
      }
    };

    return {
      ...initial,

      async loadRecordings() {
        if (!allowed()) return;
        set({ listStatus: "loading", error: null });
        try {
          set({ recordings: await deps.library.list(), listStatus: "done" });
        } catch {
          set({ listStatus: "error", error: "load_failed" });
        }
      },

      async openReplay(id) {
        if (!allowed()) return;
        set({ error: null });
        try {
          const loaded = await deps.library.load(id);
          if (!loaded) return set({ replay: null, error: "not_found" });
          const data = buildReplay(loaded.samples, {
            startedAt: loaded.summary.startedAt,
            unitOf: deps.unitOf,
          });
          set({ replay: { summary: loaded.summary, data }, clock: initialClock() });
        } catch {
          set({ error: "load_failed" });
        }
      },

      closeReplay() {
        set({ replay: null, clock: initialClock() });
      },

      play() {
        if (!get().replay || !deps.isEnabled()) return;
        set({ clock: playClock(get().clock, now(), duration()) });
      },

      pause() {
        set({ clock: pauseClock(get().clock, now(), duration()) });
      },

      seek(positionMs) {
        set({ clock: seekClock(get().clock, positionMs, now(), duration()) });
      },

      setSpeed(speed) {
        set({ clock: setClockSpeed(get().clock, speed, now(), duration()) });
      },

      tick() {
        const clock = get().clock;
        if (!clock.playing) return;
        set({ clock: advanceClock(clock, now(), duration()) });
      },

      replaySeries() {
        const replay = get().replay;
        return replay ? seriesAt(replay.data, get().clock.positionMs) : {};
      },

      async exportRecording(id) {
        if (!allowed()) return;
        if (isActive(id)) return set({ error: "recording_active" });
        set({ error: null });
        let file: { name: string; csv: string } | "not_found" | "failed";
        try {
          const loaded = await deps.library.load(id);
          file = loaded
            ? {
                name: csvFileName("recording", loaded.summary.startedAt),
                csv: buildCsv(loaded.samples, {
                  startedAt: loaded.summary.startedAt,
                  describe: deps.describe,
                }),
              }
            : "not_found";
        } catch {
          file = "failed";
        }
        if (file === "not_found") return set({ error: "not_found" });
        if (file === "failed") return set({ exportStatus: "error", error: "export_failed" });
        await share(file.name, file.csv);
      },

      async exportLive() {
        if (!allowed()) return;
        const samples = seriesToSamples(deps.getLiveSeries());
        if (samples.length === 0) return set({ error: "no_data" });
        await share(csvFileName("live", now()), buildCsv(samples, { describe: deps.describe }));
      },

      async deleteRecording(id) {
        if (!allowed()) return;
        if (isActive(id)) return set({ error: "recording_active" });
        set({ error: null });
        try {
          await deps.library.remove(id);
        } catch {
          return set({ error: "delete_failed" });
        }
        set((s) => ({
          recordings: s.recordings.filter((r) => r.id !== id),
          ...(s.replay?.summary.id === id ? { replay: null, clock: initialClock() } : {}),
        }));
      },

      buildQr() {
        if (!allowed()) return;
        try {
          const payload = buildSharePayload(deps.getShareInput());
          const qrText = encodeSharePayload(payload);
          // Show what the code really holds (values or codes may have been cut to fit).
          const decoded = decodeSharePayload(qrText);
          set({ qrText, qrPayload: decoded.ok ? decoded.payload : payload, error: null });
        } catch {
          set({ qrText: null, qrPayload: null, error: "qr_failed" });
        }
      },

      clearError() {
        set({ error: null });
      },

      onEngineerModeChanged(enabled) {
        if (!enabled) set({ ...initial, clock: initialClock() });
      },
    };
  });
}
