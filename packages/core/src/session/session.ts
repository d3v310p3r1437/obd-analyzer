import { ElmError } from "../elm/errors.js";
import type { ObdResponse } from "../elm/parse.js";
import type { ProtocolInfo } from "../elm/protocols.js";
import type { CommandOptions } from "../elm/driver.js";
import {
  groupDtcsByEcu,
  parseClearDtcResponse,
  type ClearResult,
  type DtcKind,
  type EcuDtcs,
} from "../obd2/dtcs.js";
import {
  groupMonitorTestsByEcu,
  isSupportedRangeId,
  parseSupportedMids,
  type EcuMonitorTests,
  type Mode06Exchange,
} from "../obd2/mode06.js";
import { readMode09, type Mode09Item, type Mode09Result } from "../obd2/mode09.js";
import {
  decodeMode01Response,
  decodeMode02Response,
  decodePid,
  decodeSupportedPids,
  type DecodedFreezeFrame,
  type DecodedPid,
} from "../obd2/pids.js";
import {
  assessRecentClear,
  decodeReadiness,
  type Readiness,
  type RecentClearAssessment,
} from "../obd2/readiness.js";
import { TransportAbortError } from "../transport/errors.js";
import { clearTimer, now, setTimer, type AbortSignalLike } from "../util/env.js";
import type { WriteGate } from "./write-gate.js";

/** What the session needs from a driver. `ElmDriver` implements it. */
export interface ObdRequester {
  request(request: Uint8Array | string, opts?: CommandOptions): Promise<ObdResponse[]>;
  readonly protocol: ProtocolInfo | null;
}

export interface SessionOptions {
  /**
   * Minimum time between requests (default 100 ms = 10 requests/s, the SECURITY.md §2 limit).
   * 0 is allowed only for tests and trace replay.
   */
  minIntervalMs?: number;
  /** Required for clearDtcs; must be the same gate the driver was created with. */
  writeGate?: WriteGate;
}

export interface ClearDtcsOptions {
  /** The user went through the warning and the second confirmation. */
  userConfirmed: boolean;
  /** Build allows writes to real vehicles (OBDA_LIVE, CLAUDE.md hard rule 1). */
  liveWritesEnabled: boolean;
  /** Connected to the simulator rather than a real vehicle. */
  isSimulator: boolean;
  signal?: AbortSignalLike;
}

export type ClearDtcsRefusal =
  | "not_confirmed"
  | "live_writes_disabled"
  | "no_write_gate"
  | "engine_running"
  | "vehicle_moving"
  | "precondition_unknown";

export type ClearDtcsOutcome = { ok: true; results: ClearResult[] } | { ok: false; reason: ClearDtcsRefusal };

/** Window in which the single Mode 04 request must be sent once the checks pass. */
const CLEAR_WINDOW_MS = 5000;

export interface StepError {
  step: string;
  code: string;
  message: string;
}

export interface AllDtcs {
  stored: EcuDtcs[];
  pending: EcuDtcs[];
  permanent: EcuDtcs[];
}

export interface ScanCounters {
  distanceSinceClearKm?: number;
  warmupsSinceClear?: number;
  minutesSinceClear?: number;
  distanceWithMilKm?: number;
  minutesWithMil?: number;
}

export interface VehicleScan {
  protocol: ProtocolInfo | null;
  /** ECUs that answered 0100, sorted. */
  ecus: string[];
  /** Mode 01 PIDs supported by any ECU. */
  supportedPids: number[];
  readiness: { ecu: string; readiness: Readiness }[];
  counters: ScanCounters;
  recentClear: RecentClearAssessment;
  vin: Mode09Result<"vin">[];
  calid: Mode09Result<"calid">[];
  cvn: Mode09Result<"cvn">[];
  ecuName: Mode09Result<"ecu_name">[];
  dtcs: AllDtcs;
  errors: StepError[];
}

export interface FreezeFrame {
  ecu: string;
  frame: number;
  /** DTC that caused the freeze frame to be stored (Mode 02 PID 02), null if none. */
  dtc: string | null;
  pids: DecodedFreezeFrame[];
}

export interface PidSample {
  /** Milliseconds since epoch when the response was received. */
  t: number;
  ecu: string;
  pid: DecodedPid;
}

export interface MonitorTestsReport {
  /** Per ECU: supported MIDs and decoded Mode 06 test results (raw records on non-CAN). */
  ecus: EcuMonitorTests[];
  /** Requests that failed as a whole (bus errors, timeouts); the other requests still ran. */
  errors: StepError[];
}

const MAX_REQUESTS_PER_SECOND = 10;
const SUPPORTED_BASES = [0x00, 0x20, 0x40, 0x60, 0x80, 0xa0, 0xc0, 0xe0];

const COUNTER_PIDS: [pid: number, key: keyof ScanCounters][] = [
  [0x31, "distanceSinceClearKm"],
  [0x30, "warmupsSinceClear"],
  [0x4e, "minutesSinceClear"],
  [0x21, "distanceWithMilKm"],
  [0x4d, "minutesWithMil"],
];

const MODE09_ITEMS: [item: Mode09Item, pid: number][] = [
  ["vin", 0x02],
  ["calid", 0x04],
  ["cvn", 0x06],
  ["ecu_name", 0x0a],
];

/** Stream rate that keeps requests at or below 10/s for `pidCount` PIDs. */
export function effectiveHz(pidCount: number, can: boolean, hz: number): number {
  const requestsPerCycle = Math.ceil(pidCount / (can ? 6 : 1));
  return Math.min(hz, MAX_REQUESTS_PER_SECOND / requestsPerCycle);
}

function compareEcu(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

function hexRequest(bytes: number[]): string {
  return bytes
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

function abortableSleep(ms: number, signal?: AbortSignalLike): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new TransportAbortError(signal.reason));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimer(timer);
      reject(new TransportAbortError(signal?.reason));
    };
    const timer = setTimer(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * High-level, read-only diagnostics (Mode 01/02/03/06/07/09/0A). Never sends services that change ECU
 * state; clearing DTCs is a separate, explicitly confirmed flow (P1-15).
 */
export class DiagnosticSession {
  private readonly minIntervalMs: number;
  private lastRequestAt = Number.NEGATIVE_INFINITY;

  private readonly writeGate: WriteGate | undefined;

  constructor(
    private readonly requester: ObdRequester,
    options: SessionOptions = {},
  ) {
    this.writeGate = options.writeGate;
    const interval = options.minIntervalMs ?? 1000 / MAX_REQUESTS_PER_SECOND;
    if (interval !== 0 && interval < 1000 / MAX_REQUESTS_PER_SECOND) {
      throw new RangeError(`minIntervalMs must be 0 (tests) or >= ${1000 / MAX_REQUESTS_PER_SECOND}`);
    }
    this.minIntervalMs = interval;
  }

  private get can(): boolean {
    return this.requester.protocol?.can ?? true;
  }

  private async send(bytes: number[], signal?: AbortSignalLike): Promise<ObdResponse[]> {
    if (signal?.aborted) throw new TransportAbortError(signal.reason);
    await abortableSleep(this.lastRequestAt + this.minIntervalMs - now(), signal);
    this.lastRequestAt = now();
    return this.requester.request(hexRequest(bytes), signal ? { signal } : {});
  }

  /** Runs `fn`; non-abort failures are recorded in `errors` and yield `fallback`. */
  private async step<T>(name: string, errors: StepError[], fallback: T, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (isAbort(e)) throw e;
      const code = e instanceof ElmError ? e.code : e instanceof Error ? e.name : "ERROR";
      errors.push({ step: name, code, message: e instanceof Error ? e.message : String(e) });
      return fallback;
    }
  }

  async readAllDtcs(opts: { signal?: AbortSignalLike } = {}): Promise<AllDtcs & { errors: StepError[] }> {
    const errors: StepError[] = [];
    const read = (kind: DtcKind, sid: number) =>
      this.step(`dtcs_${kind}`, errors, [] as EcuDtcs[], async () =>
        groupDtcsByEcu(await this.send([sid], opts.signal), kind, { can: this.can }),
      );
    const stored = await read("stored", 0x03);
    const pending = await read("pending", 0x07);
    const permanent = await read("permanent", 0x0a);
    return { stored, pending, permanent, errors };
  }

  /** First numeric value of a Mode 01 PID from the lowest-addressed ECU, or null if unknown. */
  private async readPidValue(pid: number, signal?: AbortSignalLike): Promise<number | null> {
    const responses = (await this.send([0x01, pid], signal)).sort((a, b) => compareEcu(a.ecu, b.ecu));
    for (const { payload } of responses) {
      if (payload[0] !== 0x41 || payload[1] !== pid) continue;
      try {
        const v = decodeMode01Response(payload)[0]?.fields[0]?.value;
        if (typeof v === "number") return v;
      } catch {
        // malformed -> treated as unknown
      }
    }
    return null;
  }

  /**
   * Clears stored/pending DTCs (Mode 04) — the only state-changing operation in the session.
   * Checks, in order: user confirmation, live-write permission (or simulator), write gate,
   * engine off (rpm 0) and vehicle stopped (speed 0); unknown values refuse (fail-safe,
   * SECURITY.md §2). Then opens the gate for exactly one request.
   */
  async clearDtcs(opts: ClearDtcsOptions): Promise<ClearDtcsOutcome> {
    const refuse = (reason: ClearDtcsRefusal): ClearDtcsOutcome => ({ ok: false, reason });
    if (!opts.userConfirmed) return refuse("not_confirmed");
    if (!opts.isSimulator && !opts.liveWritesEnabled) return refuse("live_writes_disabled");
    const gate = this.writeGate;
    if (!gate) return refuse("no_write_gate");

    const rpm = await this.readPidValue(0x0c, opts.signal);
    const speed = await this.readPidValue(0x0d, opts.signal);
    if (rpm === null || speed === null) return refuse("precondition_unknown");
    if (rpm > 0) return refuse("engine_running");
    if (speed > 0) return refuse("vehicle_moving");

    gate.open(1, CLEAR_WINDOW_MS);
    try {
      const responses = await this.send([0x04], opts.signal);
      return { ok: true, results: parseClearDtcResponse(responses) };
    } finally {
      gate.close();
    }
  }

  /**
   * Reads freeze frame `frame` (default 0): supported PIDs (02 00), the DTC that stored it (02 02)
   * and up to `maxPids` supported PIDs from the first range (01-1F), grouped per ECU.
   */
  async readFreezeFrame(
    opts: { frame?: number; maxPids?: number; signal?: AbortSignalLike } = {},
  ): Promise<FreezeFrame[]> {
    const { signal } = opts;
    const frame = opts.frame ?? 0;
    const maxPids = opts.maxPids ?? 16;
    const frames = new Map<string, FreezeFrame>();
    const wanted = new Set<number>();

    for (const { ecu, payload } of await this.send([0x02, 0x00, frame], signal)) {
      if (payload[0] !== 0x42 || payload[1] !== 0x00 || payload.length < 7) continue;
      const supported = decodeSupportedPids(0, payload.subarray(3, 7));
      if (supported.length === 0) continue;
      frames.set(ecu, { ecu, frame, dtc: null, pids: [] });
      for (const pid of supported) if (pid !== 0x02 && pid % 0x20 !== 0) wanted.add(pid);
    }
    if (frames.size === 0) return [];

    for (const { ecu, payload } of await this.send([0x02, 0x02, frame], signal)) {
      const f = frames.get(ecu);
      if (!f || payload[0] !== 0x42 || payload[1] !== 0x02 || payload.length < 5) continue;
      const v = decodeMode02Response(payload).fields[0]?.value;
      f.dtc = typeof v === "string" ? v : null;
    }

    for (const pid of [...wanted].sort((a, b) => a - b).slice(0, maxPids)) {
      for (const { ecu, payload } of await this.send([0x02, pid, frame], signal)) {
        const f = frames.get(ecu);
        if (!f || payload[0] !== 0x42 || payload[1] !== pid) continue;
        try {
          f.pids.push(decodeMode02Response(payload));
        } catch {
          // Truncated or unknown data for one PID should not lose the rest of the frame.
        }
      }
    }
    return [...frames.values()].sort((a, b) => compareEcu(a.ecu, b.ecu));
  }

  /**
   * Mode 01 PIDs supported by any ECU: follows the 00 -> 20 -> 40 ... chain while the "next
   * range" bit is set. `ecus` are the ECUs that answered 01 00, sorted.
   */
  async readSupportedPids(
    opts: { signal?: AbortSignalLike } = {},
  ): Promise<{ ecus: string[]; pids: number[] }> {
    const ecus = new Set<string>();
    const supported = new Set<number>();
    for (const base of SUPPORTED_BASES) {
      if (base !== 0 && !supported.has(base)) break;
      for (const { ecu, payload } of await this.send([0x01, base], opts.signal)) {
        if (payload[0] !== 0x41 || payload[1] !== base || payload.length < 6) continue;
        if (base === 0) ecus.add(ecu);
        for (const pid of decodeSupportedPids(base, payload.subarray(2, 6))) supported.add(pid);
      }
    }
    return { ecus: [...ecus].sort(compareEcu), pids: [...supported].sort((a, b) => a - b) };
  }

  /**
   * One Mode 01 PID from every ECU that answers it (read-only), sorted by ECU. Answers that are
   * not for this PID or cannot be decoded are skipped.
   */
  async readPidPerEcu(
    pid: number,
    opts: { signal?: AbortSignalLike } = {},
  ): Promise<{ ecu: string; pid: DecodedPid }[]> {
    if (!Number.isInteger(pid) || pid < 1 || pid > 0xff || pid % 0x20 === 0) {
      throw new RangeError(`invalid PID ${pid}`);
    }
    const out: { ecu: string; pid: DecodedPid }[] = [];
    for (const { ecu, payload } of await this.send([0x01, pid], opts.signal)) {
      if (payload[0] !== 0x41 || payload[1] !== pid) continue;
      try {
        out.push({ ecu, pid: decodePid(pid, payload.subarray(2)) });
      } catch {
        // Truncated answer from one ECU: unknown, the others still count.
      }
    }
    return out.sort((a, b) => compareEcu(a.ecu, b.ecu));
  }

  /**
   * Mode 06 on-board monitor test results (read-only). Reads the supported-MID bitmaps
   * (06 00 -> 20 -> 40 ... while the "next range" bit is set by any ECU), then each supported MID
   * once (one MID per request), and groups the answers per ECU. `mids` limits which MIDs are read.
   * Per-ECU 7F / NO DATA and failing requests do not stop the rest. On non-CAN protocols the
   * answers are kept raw (see `mode06.ts`). Requests are paced like every other session call.
   */
  async readMonitorTests(
    opts: { mids?: number[]; signal?: AbortSignalLike } = {},
  ): Promise<MonitorTestsReport> {
    const { signal } = opts;
    if (signal?.aborted) throw new TransportAbortError(signal.reason);
    const errors: StepError[] = [];
    const exchanges: Mode06Exchange[] = [];
    const can = this.can;
    const name = (id: number) => `mode06_${id.toString(16).padStart(2, "0")}`;

    const supported = new Set<number>();
    for (const base of SUPPORTED_BASES) {
      if (base !== 0 && !supported.has(base)) break;
      const responses = await this.step(name(base), errors, null as ObdResponse[] | null, () =>
        this.send([0x06, base], signal),
      );
      if (!responses) break;
      exchanges.push({ request: base, responses });
      for (const { payload } of responses) {
        if (payload[0] !== 0x46 || payload[1] !== base) continue;
        try {
          for (const id of parseSupportedMids(payload, { can })) supported.add(id);
        } catch {
          // Recorded per ECU by groupMonitorTestsByEcu.
        }
      }
    }

    const only = opts.mids ? new Set(opts.mids) : null;
    const wanted = [...supported]
      .filter((id) => !isSupportedRangeId(id) && (!only || only.has(id)))
      .sort((a, b) => a - b);
    for (const mid of wanted) {
      const responses = await this.step(name(mid), errors, null as ObdResponse[] | null, () =>
        this.send([0x06, mid], signal),
      );
      if (responses) exchanges.push({ request: mid, responses });
    }
    return { ecus: groupMonitorTestsByEcu(exchanges, { can }), errors };
  }

  async scanVehicle(opts: { signal?: AbortSignalLike } = {}): Promise<VehicleScan> {
    const { signal } = opts;
    if (signal?.aborted) throw new TransportAbortError(signal.reason);
    const errors: StepError[] = [];

    // 1. Supported PIDs.
    const supportedResult = await this.step("supported_pids", errors, { ecus: [], pids: [] }, () =>
      this.readSupportedPids(signal ? { signal } : {}),
    );
    const supported = new Set(supportedResult.pids);
    const ecuList = supportedResult.ecus;
    const primary = ecuList[0];

    // 2. Readiness per ECU (PID 01).
    const readiness = await this.step("readiness", errors, [] as VehicleScan["readiness"], async () => {
      if (!supported.has(0x01)) return [];
      const responses = await this.send([0x01, 0x01], signal);
      return responses
        .filter((r) => r.payload[0] === 0x41 && r.payload[1] === 0x01 && r.payload.length >= 6)
        .map((r) => ({ ecu: r.ecu, readiness: decodeReadiness(r.payload.subarray(2, 6), "since_clear") }))
        .sort((a, b) => compareEcu(a.ecu, b.ecu));
    });

    // 3. "Since codes cleared" counters, from the primary (lowest address, usually engine) ECU.
    const counters: ScanCounters = {};
    for (const [pid, key] of COUNTER_PIDS) {
      if (!supported.has(pid)) continue;
      await this.step(`pid_${pid.toString(16)}`, errors, undefined, async () => {
        const responses = (await this.send([0x01, pid], signal)).sort((a, b) => compareEcu(a.ecu, b.ecu));
        const r = responses.find((x) => x.payload[0] === 0x41 && x.payload[1] === pid);
        const value = r ? decodePid(pid, r.payload.subarray(2)).fields[0]?.value : undefined;
        if (typeof value === "number") counters[key] = value;
      });
    }
    const primaryReadiness = readiness.find((r) => r.ecu === primary)?.readiness;
    const recentClear = assessRecentClear({
      ...(primaryReadiness && { readiness: primaryReadiness }),
      ...counters,
    });

    // 4. Mode 09. Without an answer to 09 00 we still try the VIN, which most vehicles support.
    const mode09 = await this.step(
      "mode09_supported",
      errors,
      undefined as Set<number> | undefined,
      async () => {
        const responses = await this.send([0x09, 0x00], signal);
        const set = new Set<number>();
        for (const { payload } of responses) {
          if (payload[0] === 0x49 && payload[1] === 0x00 && payload.length >= 6) {
            for (const pid of decodeSupportedPids(0, payload.subarray(payload.length - 4))) set.add(pid);
          }
        }
        return set.size > 0 ? set : undefined;
      },
    );
    const results: Partial<Record<Mode09Item, Mode09Result<Mode09Item>[]>> = {};
    for (const [item, pid] of MODE09_ITEMS) {
      const wanted = mode09 ? mode09.has(pid) : item === "vin";
      if (!wanted) {
        results[item] = [];
        continue;
      }
      results[item] = await this.step(item, errors, [], async () =>
        readMode09(await this.send([0x09, pid], signal), item, { can: this.can }),
      );
    }

    // 5. DTCs.
    const { errors: dtcErrors, ...dtcs } = await this.readAllDtcs(signal ? { signal } : {});
    errors.push(...dtcErrors);

    return {
      protocol: this.requester.protocol,
      ecus: ecuList,
      supportedPids: [...supported].sort((a, b) => a - b),
      readiness,
      counters,
      recentClear,
      vin: (results.vin ?? []) as Mode09Result<"vin">[],
      calid: (results.calid ?? []) as Mode09Result<"calid">[],
      cvn: (results.cvn ?? []) as Mode09Result<"cvn">[],
      ecuName: (results.ecu_name ?? []) as Mode09Result<"ecu_name">[],
      dtcs,
      errors,
    };
  }

  /**
   * Polls Mode 01 PIDs at up to `hz` (1..10) cycles per second, batching up to 6 PIDs per
   * request on CAN (1 on K-Line) and lowering the rate so requests never exceed 10/s.
   * Ends quietly when `signal` aborts.
   */
  async *streamPids(
    pids: number[],
    opts: { hz: number; signal?: AbortSignalLike },
  ): AsyncGenerator<PidSample> {
    const { hz, signal } = opts;
    if (!(hz >= 1 && hz <= 10)) throw new RangeError("hz must be between 1 and 10");
    if (pids.length === 0) throw new RangeError("at least one PID is required");
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid < 1 || pid > 0xff || pid % 0x20 === 0) {
        throw new RangeError(`invalid PID ${pid}`);
      }
    }
    const perRequest = this.can ? 6 : 1;
    const groups: number[][] = [];
    for (let i = 0; i < pids.length; i += perRequest) groups.push(pids.slice(i, i + perRequest));
    const intervalMs = 1000 / effectiveHz(pids.length, this.can, hz);

    try {
      while (!signal?.aborted) {
        const cycleStart = now();
        for (const group of groups) {
          const responses = await this.send([0x01, ...group], signal);
          const t = now();
          for (const { ecu, payload } of responses) {
            if (payload[0] !== 0x41) continue;
            for (const pid of decodeMode01Response(payload)) yield { t, ecu, pid };
          }
          if (signal?.aborted) return;
        }
        await abortableSleep(cycleStart + intervalMs - now(), signal);
      }
    } catch (e) {
      if (isAbort(e)) return;
      throw e;
    }
  }
}
