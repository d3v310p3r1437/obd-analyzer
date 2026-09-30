// Trace format v1 — shared with tools/simulator (obdsim/trace.py):
//
//   # comment              (a "# meta: protocol=5" line sets the ELM protocol, default 6)
//   > 01 0C                request payload (hex)
//   < 7E8 41 0C 1A F8      response: ECU header, then the ISO-TP reassembled payload
//
// A request without "<" lines means no response. Repeated requests replay in order and wrap.

import { hexToBytes } from "../bytes/index.js";
import type { ObdResponse } from "../elm/parse.js";
import { getProtocol, type ProtocolInfo } from "../elm/protocols.js";
import type { ObdRequester } from "../session/session.js";

export interface TraceExchange {
  request: Uint8Array;
  responses: ObdResponse[];
}

export interface Trace {
  protocol: ProtocolInfo | null;
  exchanges: TraceExchange[];
}

function parseHex(text: string, lineNo: number): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = hexToBytes(text);
  } catch {
    throw new SyntaxError(`line ${lineNo}: invalid hex ${JSON.stringify(text)}`);
  }
  if (bytes.length === 0) throw new SyntaxError(`line ${lineNo}: empty payload`);
  return bytes;
}

export function parseTrace(text: string): Trace {
  const exchanges: TraceExchange[] = [];
  let protocolId = 6;
  text.split(/\r?\n/).forEach((raw, i) => {
    const lineNo = i + 1;
    const line = raw.trim();
    if (line === "") return;
    if (line.startsWith("#")) {
      const m = /protocol=([0-9A-Ca-c])\b/.exec(line);
      if (m && line.includes("meta:")) protocolId = parseInt(m[1] as string, 16);
      return;
    }
    const kind = line[0];
    const rest = line.slice(1).trim();
    if (kind === ">") {
      exchanges.push({ request: parseHex(rest, lineNo), responses: [] });
    } else if (kind === "<") {
      const last = exchanges[exchanges.length - 1];
      if (!last) throw new SyntaxError(`line ${lineNo}: response before any request`);
      const [ecu, ...payload] = rest.split(/\s+/);
      if (!ecu || !/^[0-9A-Fa-f]{2,8}$/.test(ecu))
        throw new SyntaxError(`line ${lineNo}: invalid ECU header`);
      last.responses.push({ ecu: ecu.toUpperCase(), payload: parseHex(payload.join(""), lineNo) });
    } else {
      throw new SyntaxError(`line ${lineNo}: expected '>' or '<'`);
    }
  });
  return { protocol: getProtocol(protocolId) ?? null, exchanges };
}

function key(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Replays a trace as an `ObdRequester`, so sessions can be golden-tested without an adapter. */
export class TraceRequester implements ObdRequester {
  readonly protocol: ProtocolInfo | null;
  private readonly byRequest = new Map<string, ObdResponse[][]>();
  private readonly cursor = new Map<string, number>();

  constructor(trace: Trace) {
    this.protocol = trace.protocol;
    for (const ex of trace.exchanges) {
      const k = key(ex.request);
      const list = this.byRequest.get(k) ?? [];
      list.push(ex.responses);
      this.byRequest.set(k, list);
    }
  }

  async request(request: Uint8Array | string): Promise<ObdResponse[]> {
    const k = key(typeof request === "string" ? hexToBytes(request) : request);
    const recorded = this.byRequest.get(k);
    if (!recorded) return [];
    const i = this.cursor.get(k) ?? 0;
    this.cursor.set(k, (i + 1) % recorded.length);
    return (recorded[i] as ObdResponse[]).map((r) => ({ ecu: r.ecu, payload: r.payload.slice() }));
  }
}
