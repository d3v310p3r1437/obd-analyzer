// Live data: PID selection, streaming, ring-buffered series for graphs, optional recording.
// Logic only; the screen subscribes. Request rate limits are enforced by core streamPids.

import { effectiveHz, type DecodedPid, type PidSample } from "@obda/core";
import { createStore } from "zustand";

export const MAX_SELECTED = 8;
export const SERIES_LENGTH = 300;
export const HZ_OPTIONS = [1, 2, 5, 10] as const;
export type Hz = (typeof HZ_OPTIONS)[number];

export interface LiveStreamer {
  readSupportedPids(): Promise<{ ecus: string[]; pids: number[] }>;
  streamPids(pids: number[], opts: { hz: number; signal?: AbortSignal }): AsyncGenerator<PidSample>;
}

export interface RecordedSample {
  t: number;
  ecu: string;
  pid: number;
  field: string;
  value: number;
}

export interface Recorder {
  start(meta: { vehicleId: string | null; pids: number[]; hz: number; startedAt: number }): Promise<number>;
  append(recordingId: number, samples: RecordedSample[]): Promise<void>;
  stop(recordingId: number, endedAt: number): Promise<void>;
}

export interface Series {
  t: number[];
  v: number[];
  unit: string;
}

export interface LiveState {
  supported: number[] | null;
  selected: number[];
  hz: Hz;
  status: "idle" | "loading" | "streaming" | "error";
  error: "not_connected" | "no_selection" | "stream_failed" | "load_failed" | null;
  effectiveHz: number | null;
  /** Keyed by `${ecu}:${pid}`. */
  latest: Record<string, PidSample>;
  /** Numeric fields, keyed by `${ecu}:${pid}:${field}`. */
  series: Record<string, Series>;
  recordingId: number | null;
  recordedCount: number;
  loadSupported(): Promise<void>;
  toggle(pid: number): void;
  setHz(hz: Hz): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  startRecording(): Promise<void>;
  stopRecording(): Promise<void>;
  reset(): void;
}

export interface LiveDeps {
  getStreamer(): LiveStreamer | null;
  recorder?: Recorder;
  getVehicleId?(): string | null;
  /** Samples per recording batch (default 50). */
  flushEvery?: number;
  now?(): number;
}

function isStreamable(pid: number): boolean {
  // Bitmap PIDs (00, 20, ...) and the monitor status (01) are not live values.
  return pid % 0x20 !== 0 && pid !== 0x01;
}

function numericFields(p: DecodedPid): { field: string; value: number; unit: string }[] {
  return p.fields.flatMap((f) =>
    typeof f.value === "number" ? [{ field: f.key, value: f.value, unit: f.unit }] : [],
  );
}

export function createLiveStore(deps: LiveDeps) {
  const now = deps.now ?? Date.now;
  const flushEvery = deps.flushEvery ?? 50;
  let controller: AbortController | null = null;
  let running: Promise<void> | null = null;
  let pending: RecordedSample[] = [];

  return createStore<LiveState>()((set, get) => {
    const flushRecording = async () => {
      const id = get().recordingId;
      if (id === null || !deps.recorder || pending.length === 0) return;
      const batch = pending;
      pending = [];
      await deps.recorder.append(id, batch);
      set((s) => ({ recordedCount: s.recordedCount + batch.length }));
    };

    const onSample = async (sample: PidSample) => {
      const key = `${sample.ecu}:${sample.pid.pid}`;
      const numbers = numericFields(sample.pid);
      set((s) => {
        const series = { ...s.series };
        for (const n of numbers) {
          const k = `${key}:${n.field}`;
          const prev = series[k] ?? { t: [], v: [], unit: n.unit };
          const t = [...prev.t, sample.t].slice(-SERIES_LENGTH);
          const v = [...prev.v, n.value].slice(-SERIES_LENGTH);
          series[k] = { t, v, unit: n.unit };
        }
        return { latest: { ...s.latest, [key]: sample }, series };
      });
      if (get().recordingId !== null) {
        for (const n of numbers) {
          pending.push({ t: sample.t, ecu: sample.ecu, pid: sample.pid.pid, field: n.field, value: n.value });
        }
        if (pending.length >= flushEvery) {
          // Flush whole batches; the remainder is written on stop.
          const batches = Math.floor(pending.length / flushEvery) * flushEvery;
          const keep = pending.slice(batches);
          pending = pending.slice(0, batches);
          await flushRecording();
          pending = keep;
        }
      }
    };

    return {
      supported: null,
      selected: [],
      hz: 2,
      status: "idle",
      error: null,
      effectiveHz: null,
      latest: {},
      series: {},
      recordingId: null,
      recordedCount: 0,

      async loadSupported() {
        const streamer = deps.getStreamer();
        if (!streamer) return set({ status: "error", error: "not_connected" });
        set({ status: "loading", error: null });
        try {
          const { pids } = await streamer.readSupportedPids();
          set({ supported: pids.filter(isStreamable), status: "idle" });
        } catch {
          set({ status: "error", error: "load_failed" });
        }
      },

      toggle(pid) {
        set((s) => {
          if (s.selected.includes(pid)) return { selected: s.selected.filter((p) => p !== pid) };
          if (s.selected.length >= MAX_SELECTED || !isStreamable(pid)) return {};
          return { selected: [...s.selected, pid] };
        });
      },

      setHz(hz) {
        set({ hz });
      },

      async start() {
        if (running) return;
        const streamer = deps.getStreamer();
        if (!streamer) return set({ status: "error", error: "not_connected" });
        const { selected, hz } = get();
        if (selected.length === 0) return set({ status: "error", error: "no_selection" });
        controller = new AbortController();
        const signal = controller.signal;
        // CAN batches up to 6 PIDs per request; the store does not know the protocol, so assume CAN
        // for display. Core enforces the real limit.
        set({ status: "streaming", error: null, effectiveHz: effectiveHz(selected.length, true, hz) });
        running = (async () => {
          try {
            for await (const sample of streamer.streamPids(selected, { hz, signal })) await onSample(sample);
            if (get().status === "streaming") set({ status: "idle" });
          } catch {
            set({ status: "error", error: "stream_failed" });
          }
        })();
        await running;
        running = null;
      },

      async stop() {
        controller?.abort();
        controller = null;
        await get().stopRecording();
        set({ status: "idle" });
      },

      async startRecording() {
        if (!deps.recorder || get().recordingId !== null) return;
        const id = await deps.recorder.start({
          vehicleId: deps.getVehicleId?.() ?? null,
          pids: get().selected,
          hz: get().hz,
          startedAt: now(),
        });
        pending = [];
        set({ recordingId: id, recordedCount: 0 });
      },

      async stopRecording() {
        const id = get().recordingId;
        if (id === null || !deps.recorder) return;
        await flushRecording();
        await deps.recorder.stop(id, now());
        set({ recordingId: null });
      },

      reset() {
        controller?.abort();
        controller = null;
        pending = [];
        set({
          supported: null,
          status: "idle",
          error: null,
          effectiveHz: null,
          latest: {},
          series: {},
          recordingId: null,
        });
      },
    };
  });
}
