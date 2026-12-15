// Mode 06 — on-board monitoring test results (SAE J1979 / ISO 15031-5).
//
// CAN (ISO 15765-4) format, decoded fully:
//   request  `06 <MID>`; MID 00/20/40/.../E0 asks for the supported-MID bitmap of the next 32 MIDs.
//   supported response `46 <base> <4 bitmap bytes>` (several base+bitmap pairs when several were asked).
//   test response `46` followed by one or more 9-byte records:
//   `<MID> <TID> <Unit and Scaling ID> <value u16/s16> <min limit> <max limit>` (big endian).
//   One MID may carry several records (one per TID), and the MID byte repeats in every record.
//
// Non-CAN (ISO 9141-2 / ISO 14230 / J1850) uses the older TID-based layout whose meaning is
// manufacturer specific (component IDs, one limit and a limit-type bit). It is NOT decoded here:
// such answers are kept as raw records (`rawRecords`) so they can be shown as hex or saved.

import type { ObdResponse } from "../elm/parse.js";
import { decodeSupportedPids, type LocalizedName } from "./pids.js";

// -- Unit and Scaling IDs (SAE J1979 Appendix E) -------------------------------------------------

export interface UnitScaling {
  id: number;
  /** IDs 0x81..0xFE carry two's complement (s16) values; 0x01..0x7F are unsigned (u16). */
  signed: boolean;
  /** Physical value = raw * scale + offset. */
  scale: number;
  offset: number;
  unit: string;
  /** False for IDs not in the table (reserved / unknown); the raw value is then returned as is. */
  known: boolean;
  /** Entry found in only one reference table (python-OBD), not confirmed by a second source yet. */
  unverified?: true;
}

type UasEntry = [scale: number, unit: string, offset?: number, unverified?: "unverified"];

/**
 * The only place that holds scaling and unit data, after SAE J1979 (2014+) Appendix E. Cross-checked
 * against python-OBD (this table's origin) and scapy's independent table
 * (scapy/contrib/automotive/obd/mid/mids.py). Entries marked "unverified" appear in python-OBD only
 * (0x3A-0x41, 0x87, 0x99, 0xAD, 0xAE, 0xFC) and should be checked against the published table
 * (P0-08 traces).
 */
const UAS_TABLE: Readonly<Record<number, UasEntry>> = {
  // unsigned ----------------------------------------------------------------------------------
  0x01: [1, "count"],
  0x02: [0.1, "count"],
  0x03: [0.01, "count"],
  0x04: [0.001, "count"],
  0x05: [0.0000305, "count"],
  0x06: [0.000305, "count"],
  0x07: [0.25, "rpm"],
  0x08: [0.01, "km/h"],
  0x09: [1, "km/h"],
  0x0a: [0.122, "mV"],
  0x0b: [0.001, "V"],
  0x0c: [0.01, "V"],
  0x0d: [0.00390625, "mA"],
  0x0e: [0.001, "A"],
  0x0f: [0.01, "A"],
  0x10: [1, "ms"],
  0x11: [100, "ms"],
  0x12: [1, "s"],
  0x13: [1, "mΩ"],
  0x14: [1, "Ω"],
  0x15: [1, "kΩ"],
  0x16: [0.1, "°C", -40],
  0x17: [0.01, "kPa"],
  0x18: [0.0117, "kPa"],
  0x19: [0.079, "kPa"],
  0x1a: [1, "kPa"],
  0x1b: [10, "kPa"],
  0x1c: [0.01, "°"],
  0x1d: [0.5, "°"],
  0x1e: [0.0000305, "lambda"],
  0x1f: [0.05, "A/F ratio"],
  0x20: [0.00390625, "ratio"],
  0x21: [1, "mHz"],
  0x22: [1, "Hz"],
  0x23: [1, "kHz"],
  0x24: [1, "count"],
  0x25: [1, "km"],
  0x26: [0.1, "mV/ms"],
  0x27: [0.01, "g/s"],
  0x28: [1, "g/s"],
  0x29: [0.25, "Pa/s"],
  0x2a: [0.001, "kg/h"],
  0x2b: [1, "count"], // "switches"
  0x2c: [0.01, "g/cyl"],
  0x2d: [0.01, "mg/stroke"],
  0x2e: [1, "bool"], // 0 = false, otherwise true
  0x2f: [0.01, "%"],
  0x30: [0.001526, "%"],
  0x31: [0.001, "L"],
  0x32: [0.0000305, "in"],
  0x33: [0.00024414, "lambda"],
  0x34: [1, "min"],
  0x35: [10, "ms"],
  0x36: [0.01, "g"],
  0x37: [0.1, "g"],
  0x38: [1, "g"],
  0x39: [0.01, "%", -327.68],
  0x3a: [0.001, "g", 0, "unverified"],
  0x3b: [0.0001, "g", 0, "unverified"],
  0x3c: [0.1, "µs", 0, "unverified"],
  0x3d: [0.01, "mA", 0, "unverified"],
  0x3e: [0.00006103516, "mm²", 0, "unverified"],
  0x3f: [0.01, "L", 0, "unverified"],
  0x40: [1, "ppm", 0, "unverified"],
  0x41: [0.01, "µA", 0, "unverified"],
  // signed ------------------------------------------------------------------------------------
  0x81: [1, "count"],
  0x82: [0.1, "count"],
  0x83: [0.01, "count"],
  0x84: [0.001, "count"],
  0x85: [0.0000305, "count"],
  0x86: [0.000305, "count"],
  0x87: [1, "ppm", 0, "unverified"],
  0x8a: [0.122, "mV"],
  0x8b: [0.001, "V"],
  0x8c: [0.01, "V"],
  0x8d: [0.00390625, "mA"],
  0x8e: [0.001, "A"],
  0x90: [1, "ms"],
  0x96: [0.1, "°C"],
  0x99: [0.1, "kPa", 0, "unverified"],
  0x9c: [0.01, "°"],
  0x9d: [0.5, "°"],
  0xa8: [1, "g/s"],
  0xa9: [0.25, "Pa/s"],
  0xad: [0.01, "mg/stroke", 0, "unverified"],
  0xae: [0.1, "mg/stroke", 0, "unverified"],
  0xaf: [0.01, "%"],
  0xb0: [0.003052, "%"],
  0xb1: [2, "mV/s"],
  0xfc: [0.01, "kPa", 0, "unverified"],
  0xfd: [0.001, "kPa"],
  0xfe: [0.25, "Pa"],
};

/**
 * Unit and Scaling ID lookup. Unknown IDs keep the raw value (scale 1, unit "raw"); their
 * signedness follows the standard's ranges (0x80 and above = signed) — a heuristic.
 */
export function lookupUnitScaling(id: number): UnitScaling {
  const signed = id >= 0x80;
  const entry = UAS_TABLE[id];
  if (!entry) return { id, signed, scale: 1, offset: 0, unit: "raw", known: false };
  const [scale, unit, offset = 0, unverified] = entry;
  const out: UnitScaling = { id, signed, scale, offset, unit, known: true };
  if (unverified) out.unverified = true;
  return out;
}

// -- OBD Monitor IDs (MID) ----------------------------------------------------------------------

export interface MonitorGroup {
  key: string;
  name: LocalizedName;
  /** One-line explanation of what the monitor checks. */
  description: LocalizedName;
}

export const MONITOR_GROUPS = {
  o2_sensor: {
    key: "o2_sensor",
    name: { mn: "Хүчилтөрөгчийн мэдрэгч", en: "Oxygen sensor" },
    description: {
      mn: "Утааны хий дэх хүчилтөрөгчийг хэмжих мэдрэгчийн хүчдэл, хариу өгөх хурдыг шалгана.",
      en: "Checks oxygen sensor voltages and response time.",
    },
  },
  catalyst: {
    key: "catalyst",
    name: { mn: "Катализатор", en: "Catalyst" },
    description: {
      mn: "Катализатор утааг хэр сайн цэвэрлэж байгааг шалгана.",
      en: "Checks how well the catalytic converter cleans the exhaust.",
    },
  },
  egr: {
    key: "egr",
    name: { mn: "EGR систем", en: "EGR system" },
    description: {
      mn: "Утааны хийг буцааж оруулах (EGR) урсгал зөв эсэхийг шалгана.",
      en: "Checks exhaust gas recirculation flow.",
    },
  },
  vvt: {
    key: "vvt",
    name: { mn: "Хувьсах хавхлагын хугацаа (VVT)", en: "Variable valve timing (VVT)" },
    description: {
      mn: "Хавхлагын хугацаа зорилтот утгаа барьж байгааг шалгана.",
      en: "Checks that valve timing follows its target.",
    },
  },
  evap: {
    key: "evap",
    name: { mn: "Ууршилтын систем (EVAP)", en: "Evaporative system (EVAP)" },
    description: {
      mn: "Түлшний уурын системд алдагдал (нүх) байгаа эсэх, цэвэрлэх урсгалыг шалгана.",
      en: "Checks the fuel vapour system for leaks and purge flow.",
    },
  },
  o2_heater: {
    key: "o2_heater",
    name: { mn: "O2 мэдрэгчийн халаагуур", en: "Oxygen sensor heater" },
    description: {
      mn: "O2 мэдрэгчийн халаагуурын гүйдэл, эсэргүүцлийг шалгана.",
      en: "Checks oxygen sensor heater current and resistance.",
    },
  },
  heated_catalyst: {
    key: "heated_catalyst",
    name: { mn: "Халаагууртай катализатор", en: "Heated catalyst" },
    description: {
      mn: "Катализаторын халаагуурыг шалгана.",
      en: "Checks the catalyst heater.",
    },
  },
  secondary_air: {
    key: "secondary_air",
    name: { mn: "Хоёрдогч агаарын систем", en: "Secondary air system" },
    description: {
      mn: "Хүйтэн асаалтын үед утааны хоолойд агаар шахах системийг шалгана.",
      en: "Checks the system that pumps air into the exhaust on cold start.",
    },
  },
  fuel_system: {
    key: "fuel_system",
    name: { mn: "Түлшний систем", en: "Fuel system" },
    description: {
      mn: "Түлшний засвар (trim) зөвшөөрөгдөх хязгаартаа байгааг шалгана.",
      en: "Checks that fuel trims stay within limits.",
    },
  },
  boost: {
    key: "boost",
    name: { mn: "Турбо даралтын удирдлага", en: "Boost pressure control" },
    description: {
      mn: "Турбо даралт зорилтот утгаа барьж байгааг шалгана.",
      en: "Checks that boost pressure follows its target.",
    },
  },
  nox_adsorber: {
    key: "nox_adsorber",
    name: { mn: "NOx шингээгч", en: "NOx adsorber" },
    description: {
      mn: "NOx шингээгч катализаторын үр ашгийг шалгана.",
      en: "Checks NOx adsorber efficiency.",
    },
  },
  nox_catalyst: {
    key: "nox_catalyst",
    name: { mn: "NOx / SCR катализатор", en: "NOx / SCR catalyst" },
    description: {
      mn: "NOx бууруулах (SCR) катализаторын үр ашгийг шалгана.",
      en: "Checks NOx reduction (SCR) catalyst efficiency.",
    },
  },
  misfire: {
    key: "misfire",
    name: { mn: "Тэсрэлт алдагдах (misfire)", en: "Misfire" },
    description: {
      mn: "Цилиндр бүрт тэсрэлт алдагдсан тоог шалгана.",
      en: "Counts misfires per cylinder.",
    },
  },
  pm_filter: {
    key: "pm_filter",
    name: { mn: "Тоосонцрын шүүлтүүр (DPF)", en: "Particulate filter" },
    description: {
      mn: "Тоосонцрын шүүлтүүрийн бөглөрөл, үр ашгийг шалгана.",
      en: "Checks particulate filter loading and efficiency.",
    },
  },
} as const satisfies Record<string, MonitorGroup>;

export type MonitorGroupKey = keyof typeof MONITOR_GROUPS;

interface MidDef {
  key: string;
  name: LocalizedName;
  group: MonitorGroupKey;
}

/** Standard MIDs, SAE J1979 Appendix D. */
const MID_DEFINITIONS: ReadonlyMap<number, MidDef> = (() => {
  const m = new Map<number, MidDef>();
  const banks = (first: number, group: MonitorGroupKey, key: string, mn: string, en: string, n = 4): void => {
    for (let b = 1; b <= n; b++) {
      m.set(first + b - 1, {
        key: `${key}_b${b}`,
        name: { mn: `${mn} — эгнээ ${b}`, en: `${en} bank ${b}` },
        group,
      });
    }
  };
  const sensors = (first: number, group: MonitorGroupKey, key: string, mn: string, en: string): void => {
    for (let i = 0; i < 16; i++) {
      const bank = (i >> 2) + 1;
      const sensor = (i & 3) + 1;
      m.set(first + i, {
        key: `${key}_b${bank}s${sensor}`,
        name: { mn: `${mn} — эгнээ ${bank}, мэдрэгч ${sensor}`, en: `${en} bank ${bank} sensor ${sensor}` },
        group,
      });
    }
  };
  sensors(0x01, "o2_sensor", "o2", "Хүчилтөрөгчийн мэдрэгч", "Oxygen sensor monitor");
  banks(0x21, "catalyst", "catalyst", "Катализатор", "Catalyst monitor");
  banks(0x31, "egr", "egr", "EGR", "EGR monitor");
  banks(0x35, "vvt", "vvt", "VVT", "VVT monitor");
  const evap: [number, string, LocalizedName][] = [
    [0x39, "evap_cap_off", { mn: 'EVAP — таг онгорхой / 0.150" нүх', en: 'EVAP monitor (cap off / 0.150")' }],
    [0x3a, "evap_0090", { mn: 'EVAP — 0.090" нүх', en: 'EVAP monitor (0.090")' }],
    [0x3b, "evap_0040", { mn: 'EVAP — 0.040" нүх', en: 'EVAP monitor (0.040")' }],
    [0x3c, "evap_0020", { mn: 'EVAP — 0.020" нүх', en: 'EVAP monitor (0.020")' }],
    [0x3d, "purge_flow", { mn: "EVAP цэвэрлэх урсгал", en: "Purge flow monitor" }],
  ];
  for (const [mid, key, name] of evap) m.set(mid, { key, name, group: "evap" });
  sensors(0x41, "o2_heater", "o2_heater", "O2 халаагуур", "O2 sensor heater monitor");
  banks(0x61, "heated_catalyst", "heated_catalyst", "Халаагууртай катализатор", "Heated catalyst monitor");
  for (let i = 1; i <= 4; i++) {
    m.set(0x70 + i, {
      key: `secondary_air_${i}`,
      name: { mn: `Хоёрдогч агаар ${i}`, en: `Secondary air monitor ${i}` },
      group: "secondary_air",
    });
  }
  banks(0x81, "fuel_system", "fuel_system", "Түлшний систем", "Fuel system monitor");
  banks(0x85, "boost", "boost", "Турбо даралт", "Boost pressure control monitor", 2);
  banks(0x90, "nox_adsorber", "nox_adsorber", "NOx шингээгч", "NOx adsorber monitor", 2);
  banks(0x98, "nox_catalyst", "nox_catalyst", "NOx/SCR катализатор", "NOx/SCR catalyst monitor", 2);
  m.set(0xa1, {
    key: "misfire_general",
    name: { mn: "Misfire — ерөнхий өгөгдөл", en: "Misfire monitor general data" },
    group: "misfire",
  });
  for (let c = 1; c <= 12; c++) {
    m.set(0xa1 + c, {
      key: `misfire_cyl${c}`,
      name: { mn: `Misfire — цилиндр ${c}`, en: `Misfire cylinder ${c} data` },
      group: "misfire",
    });
  }
  banks(0xb0, "pm_filter", "pm_filter", "Тоосонцрын шүүлтүүр", "PM filter monitor", 2);
  return m;
})();

const hex2 = (n: number): string => n.toString(16).toUpperCase().padStart(2, "0");

export interface MonitorInfo {
  mid: number;
  key: string;
  name: LocalizedName;
  group: MonitorGroup | null;
  /** "manufacturer" for MIDs E1-FF. */
  scope: "sae" | "manufacturer";
  /** False for reserved or manufacturer-defined MIDs. */
  known: boolean;
}

export function describeMonitor(mid: number): MonitorInfo {
  const scope = mid >= 0xe1 ? "manufacturer" : "sae";
  const def = MID_DEFINITIONS.get(mid);
  if (def) return { mid, key: def.key, name: def.name, group: MONITOR_GROUPS[def.group], scope, known: true };
  const h = hex2(mid);
  const name: LocalizedName =
    scope === "manufacturer"
      ? { mn: `Үйлдвэрлэгчийн монитор ${h}`, en: `Manufacturer monitor ${h}` }
      : { mn: `Монитор ${h}`, en: `Monitor ${h}` };
  return { mid, key: `mid_${h.toLowerCase()}`, name, group: null, scope, known: false };
}

// -- Test IDs (TID) -----------------------------------------------------------------------------

/** Standard TIDs 01-0C (SAE J1979); 80-FF are manufacturer defined, the rest reserved. */
const TID_DEFINITIONS: Readonly<Record<number, [key: string, name: LocalizedName]>> = {
  0x01: [
    "rich_to_lean_threshold",
    { mn: "Баяжаас ядуу руу шилжих босго хүчдэл", en: "Rich to lean sensor threshold voltage" },
  ],
  0x02: [
    "lean_to_rich_threshold",
    { mn: "Ядуугаас баяж руу шилжих босго хүчдэл", en: "Lean to rich sensor threshold voltage" },
  ],
  0x03: [
    "low_switch_voltage",
    { mn: "Шилжих хугацаа тооцох доод хүчдэл", en: "Low sensor voltage for switch time calculation" },
  ],
  0x04: [
    "high_switch_voltage",
    { mn: "Шилжих хугацаа тооцох дээд хүчдэл", en: "High sensor voltage for switch time calculation" },
  ],
  0x05: [
    "rich_to_lean_time",
    { mn: "Баяжаас ядуу руу шилжих хугацаа", en: "Rich to lean sensor switch time" },
  ],
  0x06: [
    "lean_to_rich_time",
    { mn: "Ядуугаас баяж руу шилжих хугацаа", en: "Lean to rich sensor switch time" },
  ],
  0x07: [
    "min_voltage",
    { mn: "Тестийн үеийн хамгийн бага хүчдэл", en: "Minimum sensor voltage for test cycle" },
  ],
  0x08: [
    "max_voltage",
    { mn: "Тестийн үеийн хамгийн их хүчдэл", en: "Maximum sensor voltage for test cycle" },
  ],
  0x09: ["transition_time", { mn: "Шилжилт хоорондын хугацаа", en: "Time between sensor transitions" }],
  0x0a: ["sensor_period", { mn: "Мэдрэгчийн үе (period)", en: "Sensor period" }],
  0x0b: [
    "misfire_ewma",
    { mn: "Misfire-ийн дундаж (сүүлийн 10 аялал)", en: "EWMA misfire counts, last 10 driving cycles" },
  ],
  0x0c: [
    "misfire_count",
    { mn: "Misfire-ийн тоо (сүүлийн/одоогийн аялал)", en: "Misfire counts, last/current driving cycle" },
  ],
};

export interface TestInfo {
  tid: number;
  key: string;
  name: LocalizedName;
  scope: "sae" | "manufacturer";
  known: boolean;
}

export function describeTest(tid: number): TestInfo {
  const scope = tid >= 0x80 ? "manufacturer" : "sae";
  const def = TID_DEFINITIONS[tid];
  if (def) return { tid, key: def[0], name: def[1], scope, known: true };
  const h = hex2(tid);
  const name: LocalizedName =
    scope === "manufacturer"
      ? { mn: `Үйлдвэрлэгчийн тест ${h}`, en: `Manufacturer test ${h}` }
      : { mn: `Тест ${h}`, en: `Test ${h}` };
  return { tid, key: `tid_${h.toLowerCase()}`, name, scope, known: false };
}

// -- Parsing ------------------------------------------------------------------------------------

/** One 9-byte CAN Mode 06 record, values as unsigned 16-bit words. */
export interface Mode06Record {
  mid: number;
  tid: number;
  unitId: number;
  value: number;
  min: number;
  max: number;
}

export const MODE06_RECORD_BYTES = 9;

/** Splits the bytes after `46` into 9-byte records. Throws RangeError on a partial record. */
export function parseMode06Records(data: Uint8Array): Mode06Record[] {
  if (data.length % MODE06_RECORD_BYTES !== 0) {
    throw new RangeError(`Mode 06 data length ${data.length} is not a multiple of ${MODE06_RECORD_BYTES}`);
  }
  const out: Mode06Record[] = [];
  for (let i = 0; i < data.length; i += MODE06_RECORD_BYTES) {
    const b = (k: number): number => data[i + k] as number;
    out.push({
      mid: b(0),
      tid: b(1),
      unitId: b(2),
      value: (b(3) << 8) | b(4),
      min: (b(5) << 8) | b(6),
      max: (b(7) << 8) | b(8),
    });
  }
  return out;
}

/** True for MID/TID 00, 20, ... E0: a request for the next 32 supported IDs. */
export function isSupportedRangeId(id: number): boolean {
  return id >= 0 && id <= 0xe0 && id % 0x20 === 0;
}

/**
 * Supported IDs from one `46 <base> ...` answer, including the "next range" markers (20, 40, ...).
 * CAN: one or more `<base> <4 bytes>` pairs. Non-CAN: the last 4 bytes are taken as the bitmap
 * (heuristic: older layouts may put a component byte in between).
 */
export function parseSupportedMids(payload: Uint8Array, options: { can: boolean }): number[] {
  if (payload[0] !== 0x46) throw new RangeError("not a Mode 06 response");
  const base = payload[1] ?? -1;
  if (!isSupportedRangeId(base)) throw new RangeError("not a supported-ID response");
  const ids: number[] = [];
  if (options.can) {
    const body = payload.subarray(1);
    if (body.length === 0 || body.length % 5 !== 0) {
      throw new RangeError(`supported-MID response length ${payload.length} is not 1 + 5n`);
    }
    for (let i = 0; i < body.length; i += 5) {
      const b = body[i] as number;
      if (!isSupportedRangeId(b)) throw new RangeError(`invalid supported-MID base 0x${hex2(b)}`);
      ids.push(...decodeSupportedPids(b, body.subarray(i + 1, i + 5)));
    }
  } else {
    if (payload.length < 6) throw new RangeError("truncated supported-TID response");
    ids.push(...decodeSupportedPids(base, payload.subarray(payload.length - 4)));
  }
  return ids.filter((id) => id <= 0xff);
}

// -- Decoding -----------------------------------------------------------------------------------

export interface MonitorTestResult {
  monitor: MonitorInfo;
  test: TestInfo;
  unitId: number;
  unit: string;
  /** False when the Unit and Scaling ID is not in the table: value/min/max are then raw. */
  unitKnown: boolean;
  value: number;
  min: number;
  max: number;
  /** Raw words, already sign-extended for signed Unit and Scaling IDs. */
  raw: { value: number; min: number; max: number };
  /** min <= value <= max. */
  passed: boolean;
  /**
   * Heuristic: value and both limits are zero, which ECUs commonly report for a test that has not
   * run since the codes were cleared. `passed` is then true but says nothing.
   */
  likelyNotCompleted: boolean;
}

const s16 = (v: number): number => (v >= 0x8000 ? v - 0x10000 : v);
/** Removes floating point noise such as 0.30000000000000004. */
const tidy = (v: number): number => Number(v.toPrecision(12));

export function decodeMonitorTest(record: Mode06Record): MonitorTestResult {
  const uas = lookupUnitScaling(record.unitId);
  const word = (v: number): number => (uas.signed ? s16(v) : v);
  const raw = { value: word(record.value), min: word(record.min), max: word(record.max) };
  const phys = (v: number): number => tidy(v * uas.scale + uas.offset);
  return {
    monitor: describeMonitor(record.mid),
    test: describeTest(record.tid),
    unitId: record.unitId,
    unit: uas.unit,
    unitKnown: uas.known,
    value: phys(raw.value),
    min: phys(raw.min),
    max: phys(raw.max),
    raw,
    passed: raw.min <= raw.value && raw.value <= raw.max,
    likelyNotCompleted: raw.value === 0 && raw.min === 0 && raw.max === 0,
  };
}

/**
 * Decodes one CAN `46 ...` test response (not a supported-MID response). Throws RangeError when it
 * carries no test record (a bare `46` or `46 <MID>`) or ends in a partial record.
 */
export function decodeMode06Response(payload: Uint8Array): MonitorTestResult[] {
  if (payload[0] !== 0x46) throw new RangeError("not a Mode 06 response");
  if (payload.length > 1 && isSupportedRangeId(payload[1] as number)) {
    throw new RangeError("supported-MID response; use parseSupportedMids");
  }
  if (payload.length <= 2) throw new RangeError("Mode 06 response has no test records");
  return parseMode06Records(payload.subarray(1)).map(decodeMonitorTest);
}

// -- Grouping per ECU ---------------------------------------------------------------------------

/** One request (`06 <id>`) and every ECU's answer to it. */
export interface Mode06Exchange {
  /** The requested MID (CAN) or TID (non-CAN). */
  request: number;
  responses: ObdResponse[];
}

/** Non-CAN answer kept undecoded: the bytes after `46 <TID>`. */
export interface Mode06RawRecord {
  tid: number;
  data: Uint8Array;
}

export interface MonitorTestIssue {
  /** The requested MID/TID. */
  mid: number;
  negativeResponse?: number;
  error?: string;
}

export interface EcuMonitorTests {
  ecu: string;
  /** Supported MIDs (CAN) or TIDs (non-CAN), without the range markers 20, 40, ... */
  supportedMids: number[];
  /** CAN only. */
  tests: MonitorTestResult[];
  /** Non-CAN only: undecoded answers. */
  rawRecords: Mode06RawRecord[];
  /**
   * Per-request 7F answers, unparsable or empty messages and records for another MID; other
   * requests still count.
   */
  issues: MonitorTestIssue[];
}

function compareEcu(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

/**
 * Groups Mode 06 answers per ECU. A 7F to a test request is kept only from ECUs that listed that
 * MID as supported (others answer 7F for MIDs they never had). One bad message does not hide the rest.
 * CAN: an answer without test records, and a record whose MID is not the requested one, become
 * issues; such a record is dropped rather than attributed to the request.
 */
export function groupMonitorTestsByEcu(
  exchanges: Mode06Exchange[],
  options: { can: boolean },
): EcuMonitorTests[] {
  const groups = new Map<string, { out: EcuMonitorTests; supported: Set<number> }>();
  const group = (ecu: string) => {
    let g = groups.get(ecu);
    if (!g) {
      g = { out: { ecu, supportedMids: [], tests: [], rawRecords: [], issues: [] }, supported: new Set() };
      groups.set(ecu, g);
    }
    return g;
  };
  for (const { request, responses } of exchanges) {
    const rangeRequest = isSupportedRangeId(request);
    for (const { ecu, payload } of responses) {
      if (payload[0] === 0x7f && payload[1] === 0x06 && payload.length >= 3) {
        if (rangeRequest || groups.get(ecu)?.supported.has(request)) {
          group(ecu).out.issues.push({ mid: request, negativeResponse: payload[2] as number });
        }
        continue;
      }
      if (payload[0] !== 0x46) continue;
      const g = group(ecu);
      try {
        if (payload.length > 1 && isSupportedRangeId(payload[1] as number)) {
          for (const id of parseSupportedMids(payload, options)) g.supported.add(id);
        } else if (options.can) {
          for (const t of decodeMode06Response(payload)) {
            if (t.monitor.mid === request) {
              g.out.tests.push(t);
            } else {
              g.out.issues.push({
                mid: request,
                error: `record for MID 0x${hex2(t.monitor.mid)} in answer to MID 0x${hex2(request)}; dropped`,
              });
            }
          }
        } else {
          if (payload.length < 2) throw new RangeError("truncated Mode 06 response");
          g.out.rawRecords.push({ tid: payload[1] as number, data: payload.slice(2) });
        }
      } catch (e) {
        g.out.issues.push({ mid: request, error: `invalid Mode 06 response: ${(e as Error).message}` });
      }
    }
  }
  return [...groups.values()]
    .map(({ out, supported }) => ({
      ...out,
      supportedMids: [...supported].filter((id) => !isSupportedRangeId(id)).sort((a, b) => a - b),
    }))
    .sort((a, b) => compareEcu(a.ecu, b.ecu));
}
