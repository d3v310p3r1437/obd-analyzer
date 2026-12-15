import { TransportAbortError } from "../transport/errors.js";
import { clearTimer, now, setTimer, type AbortSignalLike } from "../util/env.js";
import { DTC_STATUS_MASK_ALL } from "./dtc.js";
import { UdsError, UdsNegativeResponseError, hex2 } from "./errors.js";
import { NRC } from "./nrc.js";
import {
  DIAGNOSTIC_SESSIONS,
  DTC_REPORT_TYPES,
  NEGATIVE_RESPONSE,
  POSITIVE_OFFSET,
  UDS_SERVICES,
  decodeDiagnosticSessionControl,
  decodeDtcCount,
  decodeDtcList,
  decodeReadDataByIdentifier,
  encodeDiagnosticSessionControl,
  encodeReadDataByIdentifier,
  encodeReadDtcInformation,
  encodeTesterPresent,
  type DiagnosticSessionName,
  type DiagnosticSessionResponse,
  type DidValue,
  type DtcCountResponse,
  type DtcListResponse,
} from "./services.js";

export interface UdsLinkOptions {
  timeoutMs: number;
  signal?: AbortSignalLike;
}

/**
 * A physically addressed channel to one ECU. `ElmUdsLink` (ELM327/STN), `TraceUdsLink` (trace
 * replay) and later a native ISO-TP link implement it.
 */
export interface UdsLink {
  /** Sends `request` to the ECU and returns the ECU's messages in arrival order ([] = no answer). */
  exchange(request: Uint8Array, opts: UdsLinkOptions): Promise<Uint8Array[]>;
  /**
   * Waits for more messages without sending anything (needed after NRC 0x78 "response pending").
   * Links that cannot listen without a request omit it.
   */
  receive?(opts: UdsLinkOptions): Promise<Uint8Array[]>;
}

/** Structural `WriteGate` (see session/write-gate.ts). */
export interface UdsWriteGate {
  tryConsume(): boolean;
}

export interface UdsClientOptions {
  /** Time to wait for the first answer (default 2000 ms; includes adapter and BLE latency). */
  p2Ms?: number;
  /** Time to wait for the final answer after each NRC 0x78 (default 5000 ms, ISO 14229-2 P2*). */
  p2StarMs?: number;
  /** Upper bound for a whole chain of "response pending" answers (default 30000 ms). */
  maxPendingMs?: number;
  /** How often NRC 0x21 (busy, repeat request) is retried (default 3). */
  busyRetries?: number;
  /** Pause before repeating after NRC 0x21 (default 200 ms). */
  busyRetryDelayMs?: number;
  /**
   * Minimum time between requests (default 100 ms = 10 requests/s, the SECURITY.md §2 limit).
   * 0 is allowed only for tests and trace replay.
   */
  minIntervalMs?: number;
  /**
   * Gate for state-changing services (here: 0x10 DiagnosticSessionControl). Without an open gate the
   * client refuses them (CLAUDE.md hard rule 1). An `ElmDriver` checks its own gate as well, so give
   * the two separate gates or open a shared one for two requests.
   */
  writeGate?: UdsWriteGate;
}

export interface UdsRequestOptions {
  signal?: AbortSignalLike;
}

const MAX_REQUESTS_PER_SECOND = 10;

/** Upper bound for a P2 value adopted from an ECU's session response (ms). */
const MAX_ADOPTED_P2_MS = 5000;

type FinalAnswer =
  { kind: "positive"; payload: Uint8Array } | { kind: "negative"; nrc: number } | { kind: "none" };

function sleep(ms: number, signal?: AbortSignalLike): Promise<void> {
  if (signal?.aborted) return Promise.reject(new TransportAbortError(signal.reason));
  if (ms <= 0) return Promise.resolve();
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

function positiveInt(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be > 0`);
  return value;
}

function nonNegativeInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be an integer >= 0`);
  return value;
}

/**
 * UDS (ISO 14229-1) client for one ECU: ReadDTCInformation (0x19), ReadDataByIdentifier (0x22),
 * TesterPresent (0x3E) and, behind a write gate, DiagnosticSessionControl (0x10). Handles negative
 * responses, NRC 0x78 (response pending) and NRC 0x21 (busy, repeat request). Requests are sent one at
 * a time and at most 10 per second.
 */
export class UdsClient {
  private p2Ms: number;
  private p2StarMs: number;
  private readonly defaultTiming: { p2Ms: number; p2StarMs: number };
  private readonly maxPendingMs: number;
  private readonly busyRetries: number;
  private readonly busyRetryDelayMs: number;
  private readonly minIntervalMs: number;
  private readonly writeGate: UdsWriteGate | undefined;
  private lastRequestAt = Number.NEGATIVE_INFINITY;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly link: UdsLink,
    options: UdsClientOptions = {},
  ) {
    this.p2Ms = positiveInt("p2Ms", options.p2Ms ?? 2000);
    this.p2StarMs = positiveInt("p2StarMs", options.p2StarMs ?? 5000);
    this.maxPendingMs = positiveInt("maxPendingMs", options.maxPendingMs ?? 30000);
    this.defaultTiming = { p2Ms: this.p2Ms, p2StarMs: this.p2StarMs };
    this.busyRetries = nonNegativeInt("busyRetries", options.busyRetries ?? 3);
    this.busyRetryDelayMs = nonNegativeInt("busyRetryDelayMs", options.busyRetryDelayMs ?? 200);
    this.writeGate = options.writeGate;
    const interval = nonNegativeInt("minIntervalMs", options.minIntervalMs ?? 1000 / MAX_REQUESTS_PER_SECOND);
    if (interval !== 0 && interval < 1000 / MAX_REQUESTS_PER_SECOND) {
      throw new RangeError(`minIntervalMs must be 0 (tests) or >= ${1000 / MAX_REQUESTS_PER_SECOND}`);
    }
    this.minIntervalMs = interval;
  }

  /**
   * Current client timeouts: raised to the ECU's values (P2 at most 5000 ms, P2* at most maxPendingMs)
   * after a switch to the extended session, back to the constructor values after the default session.
   */
  get timing(): { p2Ms: number; p2StarMs: number } {
    return { p2Ms: this.p2Ms, p2StarMs: this.p2StarMs };
  }

  // -- services ---------------------------------------------------------------------------------

  /** Reads one data identifier and returns its data bytes. */
  async readDataByIdentifier(did: number, opts: UdsRequestOptions = {}): Promise<Uint8Array> {
    const [value] = await this.readDataByIdentifiers([did], {}, opts);
    return (value as DidValue).data;
  }

  /**
   * Reads up to 3 DIDs in one request. The data length of every DID except the last is needed to
   * split the answer (`lengths`).
   */
  async readDataByIdentifiers(
    dids: readonly number[],
    lengths: Readonly<Record<number, number>> = {},
    opts: UdsRequestOptions = {},
  ): Promise<DidValue[]> {
    for (const did of dids.slice(0, -1)) {
      const len = lengths[did];
      if (len === undefined || !Number.isInteger(len) || len < 0) {
        throw new UdsError(
          "INVALID_REQUEST",
          `data length (integer >= 0) of DID 0x${did.toString(16)} is needed`,
        );
      }
    }
    const payload = await this.requireAnswer(encodeReadDataByIdentifier(dids), opts);
    return decodeReadDataByIdentifier(payload, dids, lengths);
  }

  /** 0x19 0x01: how many DTCs match `statusMask`. */
  async reportNumberOfDtcByStatusMask(
    statusMask = DTC_STATUS_MASK_ALL,
    opts: UdsRequestOptions = {},
  ): Promise<DtcCountResponse> {
    const request = encodeReadDtcInformation(DTC_REPORT_TYPES.reportNumberOfDtcByStatusMask, statusMask);
    return decodeDtcCount(await this.requireAnswer(request, opts));
  }

  /** 0x19 0x02: DTCs whose status matches `statusMask` (default: all). */
  async readDtcsByStatusMask(
    statusMask = DTC_STATUS_MASK_ALL,
    opts: UdsRequestOptions = {},
  ): Promise<DtcListResponse> {
    const type = DTC_REPORT_TYPES.reportDtcByStatusMask;
    return decodeDtcList(await this.requireAnswer(encodeReadDtcInformation(type, statusMask), opts), type);
  }

  /** 0x19 0x0A: every DTC the ECU supports, with its current status. */
  async reportSupportedDtcs(opts: UdsRequestOptions = {}): Promise<DtcListResponse> {
    const type = DTC_REPORT_TYPES.reportSupportedDtc;
    return decodeDtcList(await this.requireAnswer(encodeReadDtcInformation(type), opts), type);
  }

  /**
   * 0x3E: keeps a non-default session alive. With `suppressResponse` (default) the ECU answers only
   * on error (ISO 14229-1), so `false` is returned when nothing came back.
   */
  async testerPresent(opts: UdsRequestOptions & { suppressResponse?: boolean } = {}): Promise<boolean> {
    const suppress = opts.suppressResponse ?? true;
    const answer = await this.transact(encodeTesterPresent(suppress), opts.signal);
    return answer !== null;
  }

  /**
   * 0x10: switches the diagnostic session (only default 0x01 and extended 0x03). Changes ECU state, so
   * it needs an open write gate (CLAUDE.md hard rule 1). Adopts the ECU's P2/P2* timing when it reports
   * them (bounded); the default session restores the constructor timing.
   */
  async diagnosticSessionControl(
    session: Extract<DiagnosticSessionName, "default" | "extended"> | number,
    opts: UdsRequestOptions = {},
  ): Promise<DiagnosticSessionResponse> {
    const id = typeof session === "number" ? session : DIAGNOSTIC_SESSIONS[session];
    const request = encodeDiagnosticSessionControl(id);
    if (!this.writeGate?.tryConsume()) {
      throw new UdsError("WRITE_BLOCKED", `service 0x10 (session 0x${hex2(id)}) changes ECU state`);
    }
    const response = decodeDiagnosticSessionControl(await this.requireAnswer(request, opts), id);
    if (id === DIAGNOSTIC_SESSIONS.default) {
      this.p2Ms = this.defaultTiming.p2Ms;
      this.p2StarMs = this.defaultTiming.p2StarMs;
    } else if (response.timing) {
      this.p2Ms = Math.max(this.p2Ms, Math.min(response.timing.p2Ms, MAX_ADOPTED_P2_MS));
      this.p2StarMs = Math.max(this.p2StarMs, Math.min(response.timing.p2StarMs, this.maxPendingMs));
    }
    return response;
  }

  // -- request / response -------------------------------------------------------------------------

  /**
   * Sends a raw read request (0x19, 0x22, 0x3E) and returns the positive response, e.g. for
   * profile-driven reads. State-changing services are refused here.
   */
  async request(request: Uint8Array, opts: UdsRequestOptions = {}): Promise<Uint8Array> {
    const sid = request[0];
    if (sid === undefined) throw new UdsError("INVALID_REQUEST", "empty request");
    if (!READ_ONLY_SERVICES.has(sid)) {
      throw new UdsError("WRITE_BLOCKED", `raw requests are limited to read services, got 0x${hex2(sid)}`);
    }
    return this.requireAnswer(request, opts);
  }

  private async requireAnswer(request: Uint8Array, opts: UdsRequestOptions): Promise<Uint8Array> {
    const payload = await this.transact(request, opts.signal);
    if (payload === null) {
      throw new UdsError("NO_RESPONSE", `no answer to service 0x${hex2(request[0] as number)}`);
    }
    return payload;
  }

  /** Serialised: one request (with its pending/busy chain) at a time. */
  private transact(request: Uint8Array, signal: AbortSignalLike | undefined): Promise<Uint8Array | null> {
    const run = () => this.transactNow(request, signal);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async transactNow(
    request: Uint8Array,
    signal: AbortSignalLike | undefined,
  ): Promise<Uint8Array | null> {
    const sid = request[0] as number;
    for (let busy = 0; ; busy++) {
      await this.throttle(signal);
      const first = await this.link.exchange(request, { timeoutMs: this.p2Ms, ...(signal && { signal }) });
      const answer = await this.finalAnswer(sid, first, signal);
      if (answer.kind === "positive") return answer.payload;
      if (answer.kind === "none") return null;
      // A gated (state-changing) request used up its gate token; never send it again on "busy".
      const retryable = sid !== UDS_SERVICES.diagnosticSessionControl;
      if (answer.nrc === NRC.busyRepeatRequest && retryable && busy < this.busyRetries) {
        await sleep(this.busyRetryDelayMs, signal);
        continue;
      }
      throw new UdsNegativeResponseError(sid, answer.nrc);
    }
  }

  /** Skips NRC 0x78 answers (waiting up to P2* for each) until the final answer arrives. */
  private async finalAnswer(
    sid: number,
    first: Uint8Array[],
    signal: AbortSignalLike | undefined,
  ): Promise<FinalAnswer> {
    let batch = first;
    let pendingSince: number | null = null;
    for (;;) {
      for (const msg of batch) {
        if (msg[0] === sid + POSITIVE_OFFSET) return { kind: "positive", payload: msg };
        if (msg[0] === NEGATIVE_RESPONSE && msg[1] === sid && msg.length >= 3) {
          const nrc = msg[2] as number;
          if (nrc !== NRC.requestCorrectlyReceivedResponsePending) return { kind: "negative", nrc };
          pendingSince ??= now();
        }
        // Anything else (e.g. a late answer to an earlier request) is ignored.
      }
      if (pendingSince === null) return { kind: "none" };
      const elapsed = now() - pendingSince;
      if (!this.link.receive) {
        throw new UdsError(
          "RESPONSE_PENDING_TIMEOUT",
          `service 0x${hex2(sid)}: ECU answered "response pending" and this link cannot wait for more`,
        );
      }
      if (elapsed >= this.maxPendingMs) {
        throw new UdsError(
          "RESPONSE_PENDING_TIMEOUT",
          `service 0x${hex2(sid)}: still pending after ${elapsed} ms`,
        );
      }
      const timeoutMs = Math.min(this.p2StarMs, this.maxPendingMs - elapsed);
      batch = await this.link.receive({ timeoutMs, ...(signal && { signal }) });
      if (batch.length === 0) {
        throw new UdsError(
          "RESPONSE_PENDING_TIMEOUT",
          `service 0x${hex2(sid)}: no final answer within ${timeoutMs} ms after "response pending"`,
        );
      }
    }
  }

  private async throttle(signal: AbortSignalLike | undefined): Promise<void> {
    if (signal?.aborted) throw new TransportAbortError(signal.reason);
    const wait = this.lastRequestAt + this.minIntervalMs - now();
    if (wait > 0) await sleep(wait, signal);
    this.lastRequestAt = now();
  }
}

/** Services `UdsClient.request` may send: they only read. */
const READ_ONLY_SERVICES: ReadonlySet<number> = new Set([
  UDS_SERVICES.readDtcInformation,
  UDS_SERVICES.readDataByIdentifier,
  UDS_SERVICES.testerPresent,
]);
