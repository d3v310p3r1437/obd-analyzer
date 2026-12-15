import { bytesToHex, hexToBytes } from "../bytes/index.js";
import { BufferedReader, type Transport } from "../transport/index.js";
import { setTimer, type AbortSignalLike } from "../util/env.js";
import { ElmError, type ElmErrorCode } from "./errors.js";
import { assembleResponses, classifyResponse, cleanLines, type ObdResponse } from "./parse.js";
import { parseDpn, type ProtocolInfo } from "./protocols.js";

const PROMPT = 0x3e; // '>'

/**
 * Services that change ECU state: clear DTCs (04), UDS session control (10), clear DTC (14),
 * security access (27), write DID (2E), IO control (2F), routine control (31).
 * Blocked unless the owner of the driver explicitly allows them (CLAUDE.md hard rule 1:
 * the app layer only does so behind OBDA_LIVE + user confirmation).
 */
export const WRITE_SERVICES: ReadonlySet<number> = new Set([0x04, 0x10, 0x14, 0x27, 0x2e, 0x2f, 0x31]);

/** Errors that mean "no bus connection on this protocol" (worth trying another protocol). */
const CONNECT_ERRORS: ReadonlySet<ElmErrorCode> = new Set([
  "UNABLE_TO_CONNECT",
  "BUS_INIT_ERROR",
  "CAN_ERROR",
  "BUS_ERROR",
]);

const KLINE_RETRY_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimer(resolve, ms)) : Promise.resolve();
}

/** ELM327 accepts at most 7 data bytes per request on CAN single frames. */
const MAX_REQUEST_BYTES = 7;

export interface WriteGateLike {
  tryConsume(): boolean;
}

export interface ElmDriverOptions {
  /** Per-command timeout (default 5000 ms). OBD requests on slow K-Line buses can take seconds. */
  timeoutMs?: number;
  /** ATZ timeout (default 3000 ms). */
  resetTimeoutMs?: number;
  /** Timeout for the 0100 vehicle probe (default 10000 ms; K-Line init is slow). */
  probeTimeoutMs?: number;
  /** ELM protocol number to force (1..0xC); 0/undefined = automatic search. */
  protocol?: number;
  /** Allow services in WRITE_SERVICES. Default false. */
  allowWriteServices?: boolean;
  /**
   * Alternative to allowWriteServices: a write request passes only if this gate lets it through
   * (see WriteGate; opened briefly by DiagnosticSession.clearDtcs after its safety checks).
   */
  writeGate?: WriteGateLike;
}

export interface AdapterInfo {
  chip: "ELM327" | "STN";
  /** ELM version string from ATI, e.g. "1.5", "2.2". */
  version: string;
  /** STN identification (STI) for OBDLink / STN-based adapters. */
  stn?: string;
  /** Heuristic, not proof. Clones often misbehave (dropped commands, no K-Line, buffer issues). */
  suspectedClone: boolean;
  cloneReasons: string[];
}

export interface InitializeOptions {
  /** Send 0100 to find the vehicle protocol (default true). */
  probeVehicle?: boolean;
  /**
   * Protocols to try one by one when the automatic search cannot connect, e.g. [5, 4, 3] for
   * K-Line (KWP fast init, KWP 5-baud init, ISO 9141-2).
   */
  protocolFallback?: number[];
  /** Pause before each fallback attempt so the K-Line bus goes idle again (default 1000 ms). */
  retryDelayMs?: number;
  signal?: AbortSignalLike;
}

export interface InitializeResult {
  adapter: AdapterInfo;
  /** Detected bus protocol; null when no vehicle answered or the probe was skipped. */
  protocol: (ProtocolInfo & { auto: boolean }) | null;
  vehicleResponded: boolean;
}

export interface CommandOptions {
  timeoutMs?: number;
  signal?: AbortSignalLike;
}

/** Physical 11-bit CAN addressing of one ECU, e.g. `{ tx: "7E0", rx: "7E8" }`. */
export interface CanTarget {
  /** CAN id the request is sent to (ATSH). */
  tx: string;
  /** CAN id the ECU answers from (ATCRA). */
  rx: string;
}

const CAN11_ID_RE = /^[0-7][0-9A-F]{2}$/;

/** Physical request ids requestTo accepts: the standard OBD/UDS ECU range 7E0..7E7 (answers on +8). */
const PHYSICAL_TX_MIN = 0x7e0;
const PHYSICAL_TX_MAX = 0x7e7;

/**
 * First bytes requestTo may send: ReadDTCInformation (19), ReadDataByIdentifier (22),
 * TesterPresent (3E) and, only through the write gate, DiagnosticSessionControl (10).
 */
const PHYSICAL_SERVICES: ReadonlySet<number> = new Set([0x10, 0x19, 0x22, 0x3e]);

/** Timeout of the header restore after requestTo; it runs without the caller's abort signal. */
const RESTORE_TIMEOUT_MS = 1000;

/** Header the adapter uses for functionally addressed OBD requests on 11-bit CAN. */
const FUNCTIONAL_HEADER = "7DF";

/** Versions never released by Elm Electronics but common on clone firmware. */
const NON_GENUINE_VERSIONS = new Set(["1.5"]);

/**
 * ELM327 / STN11xx driver on top of a byte `Transport` (BLE, TCP, serial).
 *
 * Runs with echo off, headers on, spaces on, adaptive timing; returns ISO-TP-reassembled
 * responses per ECU. Commands are serialised, so callers may issue requests concurrently.
 */
export class ElmDriver {
  private readonly reader: BufferedReader;
  private readonly timeoutMs: number;
  private readonly resetTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private initialized = false;
  private needsResync = false;
  /** ATSH/ATCRA were changed for a physical request and not restored yet. */
  private headersDirty = false;
  /** Inside requestTo: the custom headers are intended. */
  private physicalActive = false;
  private protocolInfo: (ProtocolInfo & { auto: boolean }) | null = null;

  constructor(
    private readonly transport: Transport,
    private readonly options: ElmDriverOptions = {},
  ) {
    this.reader = new BufferedReader(transport);
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 3000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 10000;
  }

  get protocol(): (ProtocolInfo & { auto: boolean }) | null {
    return this.protocolInfo;
  }

  /**
   * Resets and configures the adapter, identifies it and (unless `probeVehicle: false`) sends
   * `0100` to find the vehicle protocol. Skip the probe when the ignition may be off, so the
   * ECUs are not woken up (CLAUDE.md hard rule 4).
   */
  async initialize(opts: InitializeOptions = {}): Promise<InitializeResult> {
    const signal = opts.signal;
    const banner = await this.at("ATZ", { timeoutMs: this.resetTimeoutMs, ...(signal && { signal }) });
    this.reader.clear();
    this.headersDirty = false; // ATZ restores the default header and receive filter
    if (!banner.some((l) => /ELM327/i.test(l))) {
      throw new ElmError("NOT_ELM", `adapter did not identify as ELM327: ${banner.join(" | ")}`);
    }
    for (const cmd of ["ATE0", "ATL0", "ATS1", "ATH1", "ATAT1"]) {
      await this.expectOk(cmd, signal);
    }
    const adapter = await this.identify(signal);

    const proto = this.options.protocol ?? 0;
    await this.expectOk(`ATSP${proto.toString(16).toUpperCase()}`, signal);
    this.initialized = true;
    this.protocolInfo = null;

    let vehicleResponded = false;
    if (opts.probeVehicle !== false) {
      let probe = await this.probe(signal);
      // K-Line: the automatic search is unreliable on some adapters/ECUs; try explicit protocols.
      for (const p of opts.protocolFallback ?? []) {
        if (probe !== "connect-error") break;
        await sleep(opts.retryDelayMs ?? KLINE_RETRY_DELAY_MS);
        await this.expectOk(`ATSP${p.toString(16).toUpperCase()}`, signal);
        probe = await this.probe(signal);
      }
      vehicleResponded = probe === "data";
      if (vehicleResponded) await this.detectProtocol(signal);
    }
    return { adapter, protocol: this.protocolInfo, vehicleResponded };
  }

  /** Sends 0100 with the (longer) probe timeout: a K-Line 5-baud init alone takes 2-3 s. */
  private async probe(
    signal: AbortSignalLike | undefined,
  ): Promise<"data" | "no-data" | "connect-error" | "error"> {
    const lines = await this.raw("0100", { timeoutMs: this.probeTimeoutMs, ...(signal && { signal }) });
    const c = classifyResponse(lines);
    if (c.kind !== "error") return c.kind;
    return CONNECT_ERRORS.has(c.code) ? "connect-error" : "error";
  }

  /** Sends an OBD/UDS request and returns one message per responding ECU. `NO DATA` -> []. */
  async request(request: Uint8Array | string, opts: CommandOptions = {}): Promise<ObdResponse[]> {
    const bytes = this.validateRequest(request);
    if (!this.initialized) throw new ElmError("NOT_INITIALIZED", "call initialize() first");
    const lines = await this.raw(bytesToHex(bytes, { upper: true }), opts);
    const c = classifyResponse(lines);
    if (c.kind === "no-data") return [];
    if (c.kind === "error") throw new ElmError(c.code, c.message);
    if (!this.protocolInfo) await this.detectProtocol(opts.signal);
    const protocol = this.protocolInfo;
    if (!protocol) throw new ElmError("MALFORMED_RESPONSE", "vehicle answered but protocol is unknown");
    return assembleResponses(c.lines, protocol);
  }

  /**
   * Sends a request physically addressed to one ECU (UDS, manufacturer services): sets the header
   * (ATSH) and receive filter (ATCRA), sends, then restores the functional 7DF header. Only on 11-bit
   * CAN, after initialize() found the vehicle protocol, for tx 7E0..7E7 with rx = tx + 8. Only services
   * 19, 22 and 3E are sent; 10 passes the write gate exactly as in request(); all others are refused.
   * Returns only the messages of `target.rx`.
   */
  async requestTo(
    target: CanTarget,
    request: Uint8Array | string,
    opts: CommandOptions = {},
  ): Promise<ObdResponse[]> {
    const tx = target.tx.toUpperCase();
    const rx = target.rx.toUpperCase();
    if (!CAN11_ID_RE.test(tx) || !CAN11_ID_RE.test(rx)) {
      throw new ElmError("INVALID_REQUEST", "tx/rx must be 11-bit CAN ids (000..7FF)");
    }
    const txId = parseInt(tx, 16);
    if (txId < PHYSICAL_TX_MIN || txId > PHYSICAL_TX_MAX || parseInt(rx, 16) !== txId + 8) {
      throw new ElmError("INVALID_REQUEST", "tx must be 7E0..7E7 and rx must be tx + 8");
    }
    if (!this.initialized) throw new ElmError("NOT_INITIALIZED", "call initialize() first");
    const protocol = this.protocolInfo;
    if (!protocol?.can || protocol.idBits !== 11) {
      throw new ElmError(
        "INVALID_REQUEST",
        "physically addressed requests need a detected 11-bit CAN protocol (initialize() with the vehicle probe)",
      );
    }
    // Checked before the write gate so a refused request does not use up a gate token.
    const sid = this.parseRequest(request)[0] as number;
    if (!PHYSICAL_SERVICES.has(sid)) {
      throw new ElmError("WRITE_BLOCKED", `service 0x${bytesToHex(Uint8Array.of(sid))} is not allowed here`);
    }
    const bytes = this.validateRequest(request);
    const atOpts: CommandOptions = opts.signal ? { signal: opts.signal } : {};
    return this.exclusive(async () => {
      this.physicalActive = true;
      try {
        this.headersDirty = true;
        await this.expectOkUnlocked(`ATSH${tx}`, atOpts);
        await this.expectOkUnlocked(`ATCRA${rx}`, atOpts);
        const lines = await this.rawUnlocked(bytesToHex(bytes, { upper: true }), opts);
        const c = classifyResponse(lines);
        if (c.kind === "no-data") return [];
        if (c.kind === "error") throw new ElmError(c.code, c.message);
        return assembleResponses(c.lines, protocol).filter((r) => r.ecu === rx);
      } finally {
        this.physicalActive = false;
        // Without the caller's signal, so an abort does not skip it. Best effort: if it fails, the
        // next OBD request restores the headers before sending.
        await this.restoreHeaders({ timeoutMs: RESTORE_TIMEOUT_MS }).catch(() => undefined);
      }
    });
  }

  /**
   * True only if the adapter is the obdsim emulator (answers `AT#OBDSIM`; a real ELM327 replies
   * "?"). Used to allow test writes against the simulator without the live-write flag.
   */
  async isSimulator(opts: CommandOptions = {}): Promise<boolean> {
    const lines = await this.raw("AT#OBDSIM", opts);
    return lines.some((l) => /^OBDSIM v/.test(l));
  }

  /** Battery voltage at the OBD port (ATRV), or null if the adapter cannot tell. */
  async readVoltage(opts: CommandOptions = {}): Promise<number | null> {
    const lines = await this.raw("ATRV", opts);
    const m = /^(\d+(?:\.\d+)?)\s*V$/i.exec(lines[0] ?? "");
    return m ? Number(m[1]) : null;
  }

  // -- internals ----------------------------------------------------------------------------

  private validateRequest(request: Uint8Array | string): Uint8Array {
    const bytes = this.parseRequest(request);
    if (
      WRITE_SERVICES.has(bytes[0] as number) &&
      !this.options.allowWriteServices &&
      !this.options.writeGate?.tryConsume()
    ) {
      throw new ElmError("WRITE_BLOCKED", `service 0x${bytesToHex(bytes.slice(0, 1))} changes ECU state`);
    }
    return bytes;
  }

  /** Hex/length checks only; does not touch the write gate. */
  private parseRequest(request: Uint8Array | string): Uint8Array {
    let bytes: Uint8Array;
    if (typeof request === "string") {
      if (!/^[0-9A-Fa-f ]+$/.test(request)) throw new ElmError("INVALID_REQUEST", "request must be hex");
      try {
        bytes = hexToBytes(request);
      } catch {
        throw new ElmError("INVALID_REQUEST", "request must be whole bytes");
      }
    } else {
      bytes = request;
    }
    if (bytes.length === 0 || bytes.length > MAX_REQUEST_BYTES) {
      throw new ElmError("INVALID_REQUEST", `request must be 1..${MAX_REQUEST_BYTES} bytes`);
    }
    return bytes;
  }

  private async identify(signal: AbortSignalLike | undefined): Promise<AdapterInfo> {
    const opts = signal ? { signal } : {};
    const ati = (await this.at("ATI", opts)).join(" ");
    const version = /ELM327\s+v?(\S+)/i.exec(ati)?.[1] ?? "unknown";
    const reasons: string[] = [];
    if (NON_GENUINE_VERSIONS.has(version))
      reasons.push(`version v${version} was never released by Elm Electronics`);
    const desc = await this.at("AT@1", opts);
    if (classifyResponse(desc).kind === "error") reasons.push("AT@1 (device description) not supported");
    const sti = await this.at("STI", opts);
    const stnLine = sti.find((l) => /^STN/i.test(l));
    return {
      chip: stnLine ? "STN" : "ELM327",
      version,
      ...(stnLine && { stn: stnLine }),
      // A genuine STN answers STI; its ELM-compatible version string is not a clone signal.
      suspectedClone: !stnLine && reasons.length > 0,
      cloneReasons: stnLine ? [] : reasons,
    };
  }

  private async detectProtocol(signal: AbortSignalLike | undefined): Promise<void> {
    const lines = await this.raw("ATDPN", signal ? { signal } : {});
    const dpn = parseDpn(lines[0] ?? "");
    this.protocolInfo = dpn ? { ...dpn.protocol, auto: dpn.auto } : null;
  }

  private async expectOk(cmd: string, signal: AbortSignalLike | undefined): Promise<void> {
    checkOk(cmd, await this.at(cmd, signal ? { signal } : {}));
  }

  private async expectOkUnlocked(cmd: string, opts: CommandOptions): Promise<void> {
    checkOk(cmd, await this.rawUnlocked(cmd, opts));
  }

  /** Back to functional addressing: default receive filter and the 7DF header. */
  private async restoreHeaders(opts: CommandOptions): Promise<void> {
    await this.expectOkUnlocked("ATCRA", opts);
    await this.expectOkUnlocked(`ATSH${FUNCTIONAL_HEADER}`, opts);
    this.headersDirty = false;
  }

  private at(cmd: string, opts: CommandOptions): Promise<string[]> {
    return this.raw(cmd, opts);
  }

  /** Serialised write + read-until-prompt. */
  private raw(cmd: string, opts: CommandOptions): Promise<string[]> {
    return this.exclusive(() => this.rawUnlocked(cmd, opts));
  }

  /** Runs `fn` with the adapter to itself (commands are serialised through one queue). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Write + read-until-prompt; only call from inside `exclusive`. */
  private async rawUnlocked(cmd: string, opts: CommandOptions): Promise<string[]> {
    if (this.needsResync) await this.resync();
    // A failed restore after requestTo must not send the next OBD request to one ECU only.
    if (this.headersDirty && !this.physicalActive && !/^AT/i.test(cmd)) await this.restoreHeaders(opts);
    try {
      await this.transport.write(new Uint8Array([...cmd].map((c) => c.charCodeAt(0)).concat(0x0d)));
      const raw = await this.reader.readUntil(PROMPT, {
        timeoutMs: opts.timeoutMs ?? this.timeoutMs,
        ...(opts.signal && { signal: opts.signal }),
      });
      return cleanLines(String.fromCharCode(...raw), cmd);
    } catch (e) {
      // A late answer may still arrive; get back to a clean prompt before the next command.
      this.needsResync = true;
      throw e;
    }
  }

  /**
   * Recovers a clean prompt after a timeout/abort. Uses ATI, never a bare CR: an empty line makes
   * an ELM327 repeat the previous command, which must never happen after a write request.
   */
  private async resync(): Promise<void> {
    this.needsResync = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      this.reader.clear();
      await this.transport.write(new Uint8Array([0x41, 0x54, 0x49, 0x0d])); // "ATI\r"
      try {
        const raw = await this.reader.readUntil(PROMPT, { timeoutMs: Math.min(this.timeoutMs, 1000) });
        if (/ELM327/i.test(String.fromCharCode(...raw))) {
          this.reader.clear();
          return;
        }
      } catch {
        // try again
      }
    }
    this.needsResync = true;
    throw new ElmError("MALFORMED_RESPONSE", "adapter did not recover after a timeout");
  }
}

function checkOk(cmd: string, lines: string[]): void {
  const c = classifyResponse(lines);
  if (c.kind === "error") throw new ElmError(c.code, `${cmd}: ${c.message}`);
  if (!lines.includes("OK"))
    throw new ElmError("MALFORMED_RESPONSE", `${cmd}: expected OK, got ${lines.join(" | ")}`);
}
