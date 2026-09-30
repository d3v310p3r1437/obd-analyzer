import { hexToBytes } from "../bytes/index.js";
import { decodePci } from "../isotp/pci.js";
import { ElmError, type ElmErrorCode } from "./errors.js";
import type { ProtocolInfo } from "./protocols.js";

/** One diagnostic message from one ECU (ISO-TP reassembled on CAN). */
export interface ObdResponse {
  /** CAN id ("7E8", "18DAF110") or, for non-CAN protocols, the source address ("10"). */
  ecu: string;
  payload: Uint8Array;
}

const PROGRESS_RE = /^(SEARCHING\.\.\.|BUS INIT: \.*\s*OK|BUS INIT: \.\.\.)$/;

/** Splits raw adapter output into meaningful lines (no echo, prompt, NULs, progress messages). */
export function cleanLines(raw: string, command: string): string[] {
  const normalisedCmd = command.toUpperCase().replace(/\s+/g, "");
  const lines = raw
    .replace(/\0/g, "")
    .replace(/>\s*$/, "")
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  // With echo on, the command itself is the first line.
  if (normalisedCmd !== "" && lines[0]?.toUpperCase().replace(/\s+/g, "") === normalisedCmd) lines.shift();
  return lines.filter((l) => !PROGRESS_RE.test(l));
}

const ERRORS: [RegExp, ElmErrorCode][] = [
  [/^\?$/, "UNKNOWN_COMMAND"],
  [/^UNABLE TO CONNECT$/, "UNABLE_TO_CONNECT"],
  [/^CAN ERROR$/, "CAN_ERROR"],
  [/^BUS INIT:.*ERROR$/, "BUS_INIT_ERROR"],
  [/^BUS BUSY$/, "BUS_BUSY"],
  [/^BUS ERROR$/, "BUS_ERROR"],
  [/^<?DATA ERROR/, "DATA_ERROR"],
  [/^BUFFER FULL$/, "BUFFER_FULL"],
  [/^FB ERROR$/, "FB_ERROR"],
  [/^LV RESET$/, "LV_RESET"],
  [/^STOPPED$/, "STOPPED"],
  [/^ERR\d+$/, "INTERNAL_ERROR"],
  [/^ACT ALERT$/, "ACT_ALERT"],
];

export type ClassifiedResponse =
  | { kind: "data"; lines: string[] }
  | { kind: "no-data" }
  | { kind: "error"; code: ElmErrorCode; message: string };

export function classifyResponse(lines: string[]): ClassifiedResponse {
  for (const line of lines) {
    for (const [re, code] of ERRORS) {
      if (re.test(line)) return { kind: "error", code, message: line };
    }
  }
  if (lines.includes("NO DATA")) return { kind: "no-data" };
  return { kind: "data", lines };
}

const HEX_LINE_RE = /^[0-9A-F ]+$/i;

function malformed(line: string, why: string): ElmError {
  return new ElmError("MALFORMED_RESPONSE", `${why}: ${JSON.stringify(line)}`);
}

/**
 * Splits a headers-on (ATH1) line into header and data. Works with spaces on or off.
 * CAN: header = CAN id (3 or 8 hex digits), data = the 8-byte-or-less frame incl. PCI.
 * Non-CAN (J1850/ISO 9141/KWP): 3 header bytes (priority, target, source) + data + checksum;
 * header = source address, data = message without checksum.
 */
export function parseHeaderLine(line: string, protocol: ProtocolInfo): { header: string; data: Uint8Array } {
  if (!HEX_LINE_RE.test(line)) throw malformed(line, "non-hex adapter output");
  const compact = line.replace(/ /g, "").toUpperCase();
  if (protocol.can) {
    const idLen = protocol.idBits === 29 ? 8 : 3;
    const dataHex = compact.slice(idLen);
    if (compact.length <= idLen || dataHex.length % 2 !== 0) throw malformed(line, "bad CAN frame");
    const data = hexToBytes(dataHex);
    if (data.length > 8) throw malformed(line, "CAN frame longer than 8 bytes");
    return { header: compact.slice(0, idLen), data };
  }
  if (compact.length % 2 !== 0) throw malformed(line, "odd hex length");
  const bytes = hexToBytes(compact);
  if (bytes.length < 5) throw malformed(line, "message too short");
  return { header: compact.slice(4, 6), data: bytes.slice(3, -1) };
}

interface Pending {
  ecu: string;
  length: number;
  chunks: number[];
  next: number;
}

/** Turns data lines into per-ECU messages; ISO-TP multi-frame responses are reassembled on CAN. */
export function assembleResponses(lines: string[], protocol: ProtocolInfo): ObdResponse[] {
  const parsed = lines.map((l) => ({ line: l, ...parseHeaderLine(l, protocol) }));
  if (!protocol.can) return parsed.map((p) => ({ ecu: p.header, payload: p.data }));

  const out: ObdResponse[] = [];
  const pending = new Map<string, Pending>();
  for (const { line, header, data } of parsed) {
    const pci = decodePci(data);
    if (!pci) throw malformed(line, "invalid ISO-TP frame");
    if (pci.type === "single") {
      out.push({ ecu: header, payload: pci.data });
    } else if (pci.type === "first") {
      pending.set(header, { ecu: header, length: pci.length, chunks: Array.from(pci.data), next: 1 });
    } else if (pci.type === "consecutive") {
      const p = pending.get(header);
      if (!p) throw malformed(line, "consecutive frame without first frame");
      if (pci.sequence !== p.next) throw malformed(line, `expected sequence ${p.next}`);
      p.chunks.push(...pci.data);
      p.next = (p.next + 1) % 16;
      if (p.chunks.length >= p.length) {
        out.push({ ecu: header, payload: Uint8Array.from(p.chunks.slice(0, p.length)) });
        pending.delete(header);
      }
    } else {
      throw malformed(line, "unexpected flow control frame");
    }
  }
  if (pending.size > 0) {
    throw new ElmError(
      "MALFORMED_RESPONSE",
      `incomplete multi-frame response from ${[...pending.keys()].join(",")}`,
    );
  }
  return out;
}
