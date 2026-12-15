import { hexToBytes } from "../bytes/index.js";
import type { CanTarget, CommandOptions } from "../elm/driver.js";
import type { ObdResponse } from "../elm/parse.js";
import type { Trace } from "../trace/trace.js";
import type { UdsLink, UdsLinkOptions } from "./client.js";
import { UdsError } from "./errors.js";

/** What `ElmUdsLink` needs from a driver; `ElmDriver` implements it. */
export interface PhysicalRequester {
  requestTo(target: CanTarget, request: Uint8Array | string, opts?: CommandOptions): Promise<ObdResponse[]>;
}

/**
 * Standard 11-bit physical pair: the ECU answers on request id + 8 (7E0 -> 7E8). Only the OBD/UDS
 * ECU range 7E0..7E7 is accepted (`ElmDriver.requestTo` enforces the same); other manufacturer pairs
 * are not supported yet.
 */
export function physicalTarget(tx: number): CanTarget {
  if (!Number.isInteger(tx) || tx < 0x7e0 || tx > 0x7e7) {
    throw new UdsError("INVALID_REQUEST", `request id 0x7E0..0x7E7 expected, got ${tx}`);
  }
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(3, "0");
  return { tx: hex(tx), rx: hex(tx + 8) };
}

/**
 * UDS link through an ELM327/STN adapter. The adapter has no "listen only" command that is safe to
 * use here, so the link cannot wait after NRC 0x78 (no `receive`): a final answer is accepted only
 * when it arrives within the same adapter response as the 0x78.
 * TODO(P0-07): check on real adapters how ELM327/STN firmware handles 7F xx 78.
 */
export class ElmUdsLink implements UdsLink {
  constructor(
    private readonly driver: PhysicalRequester,
    readonly target: CanTarget,
  ) {}

  async exchange(request: Uint8Array, opts: UdsLinkOptions): Promise<Uint8Array[]> {
    const responses = await this.driver.requestTo(this.target, request, {
      timeoutMs: opts.timeoutMs,
      ...(opts.signal && { signal: opts.signal }),
    });
    const rx = this.target.rx.toUpperCase();
    return responses.filter((r) => r.ecu === rx).map((r) => r.payload);
  }
}

function key(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Replays a trace (format v1, see trace/trace.ts) as a UDS link to the ECU answering from `rx`.
 * Each recorded exchange gives the messages of one request, so a "response pending" chain is
 * recorded as several `<` lines under the same `>` line. Repeated requests replay in order and wrap.
 */
export class TraceUdsLink implements UdsLink {
  private readonly byRequest = new Map<string, Uint8Array[][]>();
  private readonly cursor = new Map<string, number>();
  private readonly rx: string;
  /** Requests in the order they were sent (hex, upper case). */
  readonly sent: string[] = [];

  constructor(trace: Trace, rx: string) {
    this.rx = rx.toUpperCase();
    for (const ex of trace.exchanges) {
      const k = key(ex.request);
      const list = this.byRequest.get(k) ?? [];
      list.push(ex.responses.filter((r) => r.ecu === this.rx).map((r) => r.payload));
      this.byRequest.set(k, list);
    }
  }

  async exchange(request: Uint8Array | string): Promise<Uint8Array[]> {
    const bytes = typeof request === "string" ? hexToBytes(request) : request;
    const k = key(bytes);
    this.sent.push(k.toUpperCase());
    const recorded = this.byRequest.get(k);
    if (!recorded) return [];
    const i = this.cursor.get(k) ?? 0;
    this.cursor.set(k, (i + 1) % recorded.length);
    return (recorded[i] as Uint8Array[]).map((p) => p.slice());
  }
}
