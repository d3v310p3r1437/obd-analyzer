// Minimal ELM327 session for the P0 CLI (headers on, CAN only).
// To be replaced by the full ELM/STN driver in @obda/core (P1-01) and ISO-TP (P1-02).

import { BufferedReader, bytesToHex, hexToBytes, utf8Decode, utf8Encode, type Transport } from "@obda/core";

export class ElmError extends Error {
  override name = "ElmError";
}

export interface EcuResponse {
  /** Response header, e.g. "7E8". */
  ecu: string;
  payload: Uint8Array;
}

export interface ElmSessionOptions {
  timeoutMs?: number;
}

const PROMPT = 0x3e; // '>'
const INIT_COMMANDS = ["ATZ", "ATE0", "ATL0", "ATS1", "ATH1", "ATSP0"];
const ERROR_RE =
  /^(\?|UNABLE TO CONNECT|CAN ERROR|BUS INIT.*|BUS BUSY|BUS ERROR|DATA ERROR.*|FB ERROR|LV RESET|STOPPED|BUFFER FULL|ERR\d+)$/;
const FRAME_RE = /^([0-9A-F]{3})((?: [0-9A-F]{2})+)$/;

/**
 * Service ids that modify ECU state: clear DTCs (04, UDS 14), write/IO control/routine (2E/2F/31),
 * security access (27), session control (10). CLAUDE.md hard rule 1: never from this tool.
 */
const WRITE_SERVICES = new Set([0x04, 0x10, 0x14, 0x27, 0x2e, 0x2f, 0x31]);

export class ElmSession {
  private readonly reader: BufferedReader;
  private readonly timeoutMs: number;

  constructor(
    private readonly transport: Transport,
    options: ElmSessionOptions = {},
  ) {
    this.reader = new BufferedReader(transport);
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async init(): Promise<void> {
    for (const cmd of INIT_COMMANDS) {
      const lines = await this.command(cmd);
      if (cmd !== "ATZ" && !lines.includes("OK")) throw new ElmError(`${cmd} failed: ${lines.join(" | ")}`);
    }
  }

  /** Sends an OBD request (hex, e.g. "010C") and returns one reassembled payload per responding ECU. */
  async request(hex: string): Promise<EcuResponse[]> {
    if (!/^([0-9A-Fa-f]{2}){1,7}$/.test(hex))
      throw new ElmError(`invalid OBD request ${JSON.stringify(hex)}`);
    const sid = hexToBytes(hex)[0] as number;
    if (WRITE_SERVICES.has(sid)) {
      throw new ElmError(`service 0x${hex.slice(0, 2)} changes ECU state; obda is read-only`);
    }
    const lines = (await this.command(hex.toUpperCase())).filter((l) => l !== "SEARCHING...");
    if (lines.includes("NO DATA")) return [];
    const bad = lines.find((l) => ERROR_RE.test(l));
    if (bad) throw new ElmError(bad);
    return reassemble(lines);
  }

  private async command(cmd: string): Promise<string[]> {
    await this.transport.write(utf8Encode(`${cmd}\r`));
    const raw = utf8Decode(await this.reader.readUntil(PROMPT, { timeoutMs: this.timeoutMs }));
    return raw
      .slice(0, -1)
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && l !== cmd);
  }
}

interface Pending {
  ecu: string;
  length: number;
  data: number[];
  nextSeq: number;
}

function reassemble(lines: string[]): EcuResponse[] {
  const done: EcuResponse[] = [];
  const pending = new Map<string, Pending>();
  for (const line of lines) {
    const m = FRAME_RE.exec(line);
    if (!m) throw new ElmError(`unexpected adapter output: ${line}`);
    const ecu = m[1] as string;
    const bytes = Array.from(hexToBytes(m[2] as string));
    const pci = bytes[0] as number;
    const type = pci >> 4;
    if (type === 0) {
      const len = pci & 0x0f;
      if (len === 0 || bytes.length < 1 + len) throw new ElmError(`bad single frame: ${line}`);
      done.push({ ecu, payload: new Uint8Array(bytes.slice(1, 1 + len)) });
    } else if (type === 1) {
      const length = ((pci & 0x0f) << 8) | (bytes[1] as number);
      pending.set(ecu, { ecu, length, data: bytes.slice(2), nextSeq: 1 });
    } else if (type === 2) {
      const p = pending.get(ecu);
      if (!p || (pci & 0x0f) !== p.nextSeq) throw new ElmError(`out-of-sequence consecutive frame: ${line}`);
      p.data.push(...bytes.slice(1));
      p.nextSeq = (p.nextSeq + 1) % 16;
    } else {
      throw new ElmError(`unexpected frame type: ${line}`);
    }
    const p = pending.get(ecu);
    if (p && p.data.length >= p.length) {
      done.push({ ecu, payload: new Uint8Array(p.data.slice(0, p.length)) });
      pending.delete(ecu);
    }
  }
  if (pending.size > 0) {
    const ecus = [...pending.keys()].join(",");
    throw new ElmError(`incomplete multi-frame response from ${ecus}`);
  }
  return done;
}

export function formatPayload(r: EcuResponse): string {
  return `${r.ecu} ${bytesToHex(r.payload, { upper: true, separator: " " })}`;
}
