// Minimal OBD-II decoders for the P0 CLI. To be replaced by @obda/core obd2 decoders (P1-03/04/05).

import { bytesToHex, readU16BE, testBitMsb } from "@obda/core";

export class DecodeError extends Error {
  override name = "DecodeError";
}

/** Mode 09 PID 02 response payload (`49 02 <count> <17 ASCII>`) -> VIN. */
export function decodeVin(payload: Uint8Array): string {
  if (payload[0] !== 0x49 || payload[1] !== 0x02) throw new DecodeError("not a Mode 09 PID 02 response");
  // Skip the item count byte, then any NUL padding some ECUs put in front.
  let start = 3;
  while (start < payload.length && payload[start] === 0x00) start++;
  const vin = String.fromCharCode(...payload.slice(start));
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) throw new DecodeError(`invalid VIN (${vin.length} chars)`);
  return vin;
}

const DTC_SYSTEMS = "PCBU";

/** Mode 03 response payload on CAN (`43 <count> <2 bytes per DTC>`) -> ["P0301", ...]. */
export function decodeDtcs(payload: Uint8Array): string[] {
  if (payload[0] !== 0x43 || payload.length < 2) throw new DecodeError("not a Mode 03 response");
  const count = payload[1] as number;
  if (payload.length !== 2 + count * 2)
    throw new DecodeError(`expected ${count} DTCs, got ${payload.length - 2} bytes`);
  const dtcs: string[] = [];
  for (let i = 2; i < payload.length; i += 2) {
    const a = payload[i] as number;
    const b = payload[i + 1] as number;
    const system = DTC_SYSTEMS.charAt(a >> 6);
    dtcs.push(
      `${system}${(a >> 4) & 0x3}${(a & 0x0f).toString(16).toUpperCase()}${bytesToHex(new Uint8Array([b]), { upper: true })}`,
    );
  }
  return dtcs;
}

export interface PidValue {
  pid: number;
  name: string;
  value: number | number[] | string;
  unit: string;
}

interface PidDef {
  name: string;
  bytes: number;
  unit: string;
  decode(data: Uint8Array): number;
}

const PIDS: Record<number, PidDef> = {
  0x05: {
    name: "Хөдөлгүүрийн хөргөлтийн шингэний температур",
    bytes: 1,
    unit: "°C",
    decode: (d) => (d[0] as number) - 40,
  },
  0x0c: { name: "Хөдөлгүүрийн эргэлт", bytes: 2, unit: "эрг/мин", decode: (d) => readU16BE(d) / 4 },
  0x0d: { name: "Машины хурд", bytes: 1, unit: "км/ц", decode: (d) => d[0] as number },
};

/** Mode 01 response payload (`41 <pid> <data>`) -> value. */
export function decodePid(payload: Uint8Array): PidValue {
  if (payload[0] !== 0x41 || payload.length < 3) throw new DecodeError("not a Mode 01 response");
  const pid = payload[1] as number;
  const data = payload.slice(2);
  if (pid % 0x20 === 0) {
    if (data.length < 4) throw new DecodeError("truncated supported-PID bitmap");
    const supported: number[] = [];
    for (let i = 0; i < 32; i++) if (testBitMsb(data, i)) supported.push(pid + i + 1);
    const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
    return { pid, name: `Дэмжигдсэн PID ${hex(pid + 1)}-${hex(pid + 0x20)}`, value: supported, unit: "" };
  }
  const def = PIDS[pid];
  if (!def) {
    return {
      pid,
      name: `PID ${bytesToHex(new Uint8Array([pid]), { upper: true })}`,
      value: bytesToHex(data, { upper: true }),
      unit: "raw",
    };
  }
  if (data.length < def.bytes)
    throw new DecodeError(`PID ${pid.toString(16)}: expected ${def.bytes} data bytes`);
  return { pid, name: def.name, value: def.decode(data), unit: def.unit };
}
