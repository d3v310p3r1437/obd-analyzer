// SAE J1979 / ISO 15031-5 Mode 01 PID definitions (formulas are the published standard ones).
// Names carry mn (primary) and en labels; enum values are stable snake_case codes that the UI localises.

import { decodeDtc } from "./dtc.js";

export type FieldValue = number | string | boolean | null | number[];

export interface DecodedField {
  key: string;
  value: FieldValue;
  unit: string;
  min?: number;
  max?: number;
}

export interface LocalizedName {
  mn: string;
  en: string;
}

export interface PidDefinition {
  pid: number;
  key: string;
  name: LocalizedName;
  /** Data bytes after the PID byte. */
  bytes: number;
  decode(d: Uint8Array): DecodedField[];
}

// -- helpers ------------------------------------------------------------------------------------

const A = (d: Uint8Array): number => d[0] as number;
const B = (d: Uint8Array): number => d[1] as number;
const C = (d: Uint8Array): number => d[2] as number;
const D = (d: Uint8Array): number => d[3] as number;
const AB = (d: Uint8Array): number => A(d) * 256 + B(d);
const CD = (d: Uint8Array): number => C(d) * 256 + D(d);
const s16 = (v: number): number => (v >= 0x8000 ? v - 0x10000 : v);

type Formula = (d: Uint8Array) => number;

function num(key: string, unit: string, min: number, max: number, f: Formula) {
  return { key, unit, min, max, f };
}

interface NumSpec {
  key: string;
  unit: string;
  min: number;
  max: number;
  f: Formula;
}

function numeric(
  pid: number,
  key: string,
  name: LocalizedName,
  bytes: number,
  fields: NumSpec[],
): PidDefinition {
  return {
    pid,
    key,
    name,
    bytes,
    decode: (d) => fields.map((s) => ({ key: s.key, value: s.f(d), unit: s.unit, min: s.min, max: s.max })),
  };
}

function single(
  pid: number,
  key: string,
  name: LocalizedName,
  bytes: number,
  unit: string,
  min: number,
  max: number,
  f: Formula,
) {
  return numeric(pid, key, name, bytes, [num("value", unit, min, max, f)]);
}

const percent = (d: Uint8Array): number => (A(d) * 100) / 255;
const trim = (v: number): number => ((v - 128) * 100) / 128;
const temp = (d: Uint8Array): number => A(d) - 40;

function enumField(table: Record<number, string>, v: number): string {
  return table[v] ?? `unknown_${v}`;
}

function enumPid(
  pid: number,
  key: string,
  name: LocalizedName,
  table: Record<number, string>,
): PidDefinition {
  return {
    pid,
    key,
    name,
    bytes: 1,
    decode: (d) => [{ key: "value", value: enumField(table, A(d)), unit: "enum" }],
  };
}

// -- enum tables --------------------------------------------------------------------------------

const FUEL_SYSTEM: Record<number, string> = {
  0: "not_present",
  1: "open_loop_temperature",
  2: "closed_loop",
  4: "open_loop_load",
  8: "open_loop_failure",
  16: "closed_loop_fault",
};

const SECONDARY_AIR: Record<number, string> = {
  1: "upstream",
  2: "downstream_of_catalyst",
  4: "outside_or_off",
  8: "pump_on_for_diagnostics",
};

/** PID 1C. JOBD values matter for Japanese-market imports. */
const OBD_STANDARD: Record<number, string> = {
  1: "obd2_carb",
  2: "obd_epa",
  3: "obd_obd2",
  4: "obd1",
  5: "not_obd_compliant",
  6: "eobd",
  7: "eobd_obd2",
  8: "eobd_obd",
  9: "eobd_obd_obd2",
  10: "jobd",
  11: "jobd_obd2",
  12: "jobd_eobd",
  13: "jobd_eobd_obd2",
};

const FUEL_TYPE: Record<number, string> = {
  0: "not_available",
  1: "gasoline",
  2: "methanol",
  3: "ethanol",
  4: "diesel",
  5: "lpg",
  6: "cng",
  7: "propane",
  8: "electric",
  9: "bifuel_gasoline",
  10: "bifuel_methanol",
  11: "bifuel_ethanol",
  12: "bifuel_lpg",
  13: "bifuel_cng",
  14: "bifuel_propane",
  15: "bifuel_electric",
  16: "bifuel_electric_combustion",
  17: "hybrid_gasoline",
  18: "hybrid_ethanol",
  19: "hybrid_diesel",
  20: "hybrid_electric",
  21: "hybrid_electric_combustion",
  22: "hybrid_regenerative",
  23: "bifuel_diesel",
};

// -- table --------------------------------------------------------------------------------------

const defs: PidDefinition[] = [];
const add = (d: PidDefinition): void => {
  defs.push(d);
};

// Supported-PID bitmaps: 00, 20, 40, ... E0.
for (let base = 0x00; base <= 0xe0; base += 0x20) {
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  add({
    pid: base,
    key: `supported_pids_${hex(base + 1)}_${hex(base + 0x20)}`,
    name: {
      mn: `Дэмжигдсэн PID ${hex(base + 1).toUpperCase()}-${hex(base + 0x20).toUpperCase()}`,
      en: `Supported PIDs ${hex(base + 1).toUpperCase()}-${hex(base + 0x20).toUpperCase()}`,
    },
    bytes: 4,
    decode: (d) => [{ key: "value", value: decodeSupportedPids(base, d), unit: "pid_list" }],
  });
}

add({
  pid: 0x01,
  key: "monitor_status",
  name: { mn: "MIL болон оношлогооны төлөв", en: "Monitor status since DTCs cleared" },
  bytes: 4,
  // Readiness monitors are decoded in P1-06; here only the headline values.
  decode: (d) => [
    { key: "mil", value: (A(d) & 0x80) !== 0, unit: "bool" },
    { key: "dtc_count", value: A(d) & 0x7f, unit: "count", min: 0, max: 127 },
    { key: "ignition", value: (B(d) & 0x08) !== 0 ? "compression" : "spark", unit: "enum" },
  ],
});
add({
  pid: 0x03,
  key: "fuel_system_status",
  name: { mn: "Түлшний системийн төлөв", en: "Fuel system status" },
  bytes: 2,
  decode: (d) => [
    { key: "fuel_system_1", value: FUEL_SYSTEM[A(d)] ?? "invalid", unit: "enum" },
    { key: "fuel_system_2", value: FUEL_SYSTEM[B(d)] ?? "invalid", unit: "enum" },
  ],
});
add(
  single(
    0x04,
    "engine_load",
    { mn: "Хөдөлгүүрийн тооцоолсон ачаалал", en: "Calculated engine load" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  single(
    0x05,
    "coolant_temp",
    { mn: "Хөргөлтийн шингэний температур", en: "Engine coolant temperature" },
    1,
    "°C",
    -40,
    215,
    temp,
  ),
);
add(
  single(
    0x06,
    "stft_bank1",
    { mn: "Түлшний богино хугацааны засвар — 1-р эгнээ", en: "Short term fuel trim — bank 1" },
    1,
    "%",
    -100,
    99.21875,
    (d) => trim(A(d)),
  ),
);
add(
  single(
    0x07,
    "ltft_bank1",
    { mn: "Түлшний урт хугацааны засвар — 1-р эгнээ", en: "Long term fuel trim — bank 1" },
    1,
    "%",
    -100,
    99.21875,
    (d) => trim(A(d)),
  ),
);
add(
  single(
    0x08,
    "stft_bank2",
    { mn: "Түлшний богино хугацааны засвар — 2-р эгнээ", en: "Short term fuel trim — bank 2" },
    1,
    "%",
    -100,
    99.21875,
    (d) => trim(A(d)),
  ),
);
add(
  single(
    0x09,
    "ltft_bank2",
    { mn: "Түлшний урт хугацааны засвар — 2-р эгнээ", en: "Long term fuel trim — bank 2" },
    1,
    "%",
    -100,
    99.21875,
    (d) => trim(A(d)),
  ),
);
add(
  single(
    0x0a,
    "fuel_pressure",
    { mn: "Түлшний даралт (манометрийн)", en: "Fuel pressure (gauge)" },
    1,
    "kPa",
    0,
    765,
    (d) => 3 * A(d),
  ),
);
add(
  single(
    0x0b,
    "intake_map",
    { mn: "Сорох коллекторын абсолют даралт", en: "Intake manifold absolute pressure" },
    1,
    "kPa",
    0,
    255,
    A,
  ),
);
add(
  single(
    0x0c,
    "engine_rpm",
    { mn: "Хөдөлгүүрийн эргэлт", en: "Engine speed" },
    2,
    "rpm",
    0,
    16383.75,
    (d) => AB(d) / 4,
  ),
);
add(single(0x0d, "vehicle_speed", { mn: "Машины хурд", en: "Vehicle speed" }, 1, "km/h", 0, 255, A));
add(
  single(
    0x0e,
    "timing_advance",
    { mn: "Оч асаалтын урьдчилгаа", en: "Timing advance" },
    1,
    "°",
    -64,
    63.5,
    (d) => A(d) / 2 - 64,
  ),
);
add(
  single(
    0x0f,
    "intake_air_temp",
    { mn: "Сорох агаарын температур", en: "Intake air temperature" },
    1,
    "°C",
    -40,
    215,
    temp,
  ),
);
add(
  single(
    0x10,
    "maf",
    { mn: "Агаарын массын урсгал (MAF)", en: "Mass air flow rate" },
    2,
    "g/s",
    0,
    655.35,
    (d) => AB(d) / 100,
  ),
);
add(
  single(
    0x11,
    "throttle_position",
    { mn: "Тохируулагч хавхлагын байрлал", en: "Throttle position" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  enumPid(
    0x12,
    "secondary_air_status",
    { mn: "Хоёрдогч агаарын төлөв", en: "Commanded secondary air status" },
    SECONDARY_AIR,
  ),
);
add(
  single(
    0x13,
    "o2_sensors_present",
    { mn: "Хүчилтөрөгчийн мэдрэгчүүд (2 эгнээ)", en: "Oxygen sensors present (2 banks)" },
    1,
    "bitmask",
    0,
    255,
    A,
  ),
);

for (let i = 0; i < 8; i++) {
  const bank = i < 4 ? 1 : 2;
  const sensor = (i % 4) + 1;
  add({
    pid: 0x14 + i,
    key: `o2_b${bank}s${sensor}`,
    name: {
      mn: `Хүчилтөрөгчийн мэдрэгч — эгнээ ${bank}, мэдрэгч ${sensor}`,
      en: `Oxygen sensor bank ${bank} sensor ${sensor}`,
    },
    bytes: 2,
    decode: (d) => [
      { key: "voltage", value: A(d) / 200, unit: "V", min: 0, max: 1.275 },
      // B = FF: sensor not used in trim calculation.
      { key: "trim", value: B(d) === 0xff ? null : trim(B(d)), unit: "%", min: -100, max: 99.21875 },
    ],
  });
}

add(
  enumPid(
    0x1c,
    "obd_standard",
    { mn: "Машины дагаж мөрддөг OBD стандарт", en: "OBD standards this vehicle conforms to" },
    OBD_STANDARD,
  ),
);
add(
  single(
    0x1d,
    "o2_sensors_present_4banks",
    { mn: "Хүчилтөрөгчийн мэдрэгчүүд (4 эгнээ)", en: "Oxygen sensors present (4 banks)" },
    1,
    "bitmask",
    0,
    255,
    A,
  ),
);
add({
  pid: 0x1e,
  key: "aux_input_status",
  name: { mn: "Туслах оролтын төлөв (PTO)", en: "Auxiliary input status (PTO)" },
  bytes: 1,
  decode: (d) => [{ key: "value", value: (A(d) & 0x01) !== 0, unit: "bool" }],
});
add(
  single(
    0x1f,
    "run_time",
    { mn: "Хөдөлгүүр асаснаас хойших хугацаа", en: "Run time since engine start" },
    2,
    "s",
    0,
    65535,
    AB,
  ),
);
add(
  single(
    0x21,
    "distance_with_mil",
    { mn: "MIL асаалттай явсан зай", en: "Distance traveled with MIL on" },
    2,
    "km",
    0,
    65535,
    AB,
  ),
);
add(
  single(
    0x22,
    "fuel_rail_pressure_rel",
    {
      mn: "Түлшний рампын даралт (коллектортой харьцуулсан)",
      en: "Fuel rail pressure (relative to manifold vacuum)",
    },
    2,
    "kPa",
    0,
    5177.265,
    (d) => 0.079 * AB(d),
  ),
);
add(
  single(
    0x23,
    "fuel_rail_gauge_pressure",
    {
      mn: "Түлшний рампын даралт (шууд тарилга/дизель)",
      en: "Fuel rail gauge pressure (diesel/direct injection)",
    },
    2,
    "kPa",
    0,
    655350,
    (d) => 10 * AB(d),
  ),
);

for (let i = 0; i < 8; i++) {
  add(
    numeric(
      0x24 + i,
      `o2_wr_voltage_s${i + 1}`,
      { mn: `Өргөн хүрээт O2 мэдрэгч ${i + 1} (хүчдэл)`, en: `Wide-range O2 sensor ${i + 1} (voltage)` },
      4,
      [
        num("lambda", "ratio", 0, 2 - 2 / 65536, (d) => (2 * AB(d)) / 65536),
        num("voltage", "V", 0, 8 - 8 / 65536, (d) => (8 * CD(d)) / 65536),
      ],
    ),
  );
}

add(single(0x2c, "commanded_egr", { mn: "Тушаасан EGR", en: "Commanded EGR" }, 1, "%", 0, 100, percent));
add(
  single(0x2d, "egr_error", { mn: "EGR-ийн алдаа", en: "EGR error" }, 1, "%", -100, 99.21875, (d) =>
    trim(A(d)),
  ),
);
add(
  single(
    0x2e,
    "commanded_evap_purge",
    { mn: "Тушаасан ууршилтын цэвэрлэгээ", en: "Commanded evaporative purge" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  single(
    0x2f,
    "fuel_tank_level",
    { mn: "Түлшний савны түвшин", en: "Fuel tank level input" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  single(
    0x30,
    "warmups_since_clear",
    { mn: "Код арилгаснаас хойших халаалтын тоо", en: "Warm-ups since codes cleared" },
    1,
    "count",
    0,
    255,
    A,
  ),
);
add(
  single(
    0x31,
    "distance_since_clear",
    { mn: "Код арилгаснаас хойш явсан зай", en: "Distance traveled since codes cleared" },
    2,
    "km",
    0,
    65535,
    AB,
  ),
);
add(
  single(
    0x32,
    "evap_vapor_pressure",
    { mn: "Ууршилтын системийн уурын даралт", en: "Evap system vapor pressure" },
    2,
    "Pa",
    -8192,
    8191.75,
    (d) => s16(AB(d)) / 4,
  ),
);
add(
  single(
    0x33,
    "barometric_pressure",
    { mn: "Агаар мандлын даралт", en: "Absolute barometric pressure" },
    1,
    "kPa",
    0,
    255,
    A,
  ),
);

for (let i = 0; i < 8; i++) {
  add(
    numeric(
      0x34 + i,
      `o2_wr_current_s${i + 1}`,
      { mn: `Өргөн хүрээт O2 мэдрэгч ${i + 1} (гүйдэл)`, en: `Wide-range O2 sensor ${i + 1} (current)` },
      4,
      [
        num("lambda", "ratio", 0, 2 - 2 / 65536, (d) => (2 * AB(d)) / 65536),
        num("current", "mA", -128, 128 - 1 / 256, (d) => CD(d) / 256 - 128),
      ],
    ),
  );
}

const CATALYST: [number, number, number][] = [
  [0x3c, 1, 1],
  [0x3d, 2, 1],
  [0x3e, 1, 2],
  [0x3f, 2, 2],
];
for (const [pid, bank, sensor] of CATALYST) {
  add(
    single(
      pid,
      `catalyst_temp_b${bank}s${sensor}`,
      {
        mn: `Катализаторын температур — эгнээ ${bank}, мэдрэгч ${sensor}`,
        en: `Catalyst temperature bank ${bank} sensor ${sensor}`,
      },
      2,
      "°C",
      -40,
      6513.5,
      (d) => AB(d) / 10 - 40,
    ),
  );
}

add(
  single(
    0x42,
    "control_module_voltage",
    { mn: "Удирдлагын модулийн хүчдэл", en: "Control module voltage" },
    2,
    "V",
    0,
    65.535,
    (d) => AB(d) / 1000,
  ),
);
add(
  single(
    0x43,
    "absolute_load",
    { mn: "Абсолют ачааллын утга", en: "Absolute load value" },
    2,
    "%",
    0,
    25700,
    (d) => (AB(d) * 100) / 255,
  ),
);
add(
  single(
    0x44,
    "commanded_lambda",
    { mn: "Тушаасан агаар-түлшний харьцаа (λ)", en: "Commanded air-fuel equivalence ratio" },
    2,
    "ratio",
    0,
    2 - 2 / 65536,
    (d) => (2 * AB(d)) / 65536,
  ),
);
add(
  single(
    0x45,
    "relative_throttle",
    { mn: "Тохируулагч хавхлагын харьцангуй байрлал", en: "Relative throttle position" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  single(
    0x46,
    "ambient_air_temp",
    { mn: "Гадаад агаарын температур", en: "Ambient air temperature" },
    1,
    "°C",
    -40,
    215,
    temp,
  ),
);
const THROTTLE_PEDAL: [number, string, LocalizedName][] = [
  [
    0x47,
    "absolute_throttle_b",
    { mn: "Тохируулагч хавхлагын абсолют байрлал B", en: "Absolute throttle position B" },
  ],
  [
    0x48,
    "absolute_throttle_c",
    { mn: "Тохируулагч хавхлагын абсолют байрлал C", en: "Absolute throttle position C" },
  ],
  [
    0x49,
    "accelerator_pedal_d",
    { mn: "Хурдасгуурын дөрөөний байрлал D", en: "Accelerator pedal position D" },
  ],
  [
    0x4a,
    "accelerator_pedal_e",
    { mn: "Хурдасгуурын дөрөөний байрлал E", en: "Accelerator pedal position E" },
  ],
  [
    0x4b,
    "accelerator_pedal_f",
    { mn: "Хурдасгуурын дөрөөний байрлал F", en: "Accelerator pedal position F" },
  ],
  [
    0x4c,
    "commanded_throttle_actuator",
    { mn: "Тушаасан тохируулагч хавхлагын идэвхжүүлэгч", en: "Commanded throttle actuator" },
  ],
];
for (const [pid, key, name] of THROTTLE_PEDAL) add(single(pid, key, name, 1, "%", 0, 100, percent));
add(
  single(
    0x4d,
    "time_with_mil",
    { mn: "MIL асаалттай ажилласан хугацаа", en: "Time run with MIL on" },
    2,
    "min",
    0,
    65535,
    AB,
  ),
);
add(
  single(
    0x4e,
    "time_since_clear",
    { mn: "Код арилгаснаас хойших хугацаа", en: "Time since trouble codes cleared" },
    2,
    "min",
    0,
    65535,
    AB,
  ),
);
add(
  numeric(
    0x4f,
    "max_values",
    {
      mn: "Хамгийн их утгууд (λ, O2 хүчдэл, O2 гүйдэл, MAP)",
      en: "Maximum values (λ, O2 voltage, O2 current, MAP)",
    },
    4,
    [
      num("max_lambda", "ratio", 0, 255, A),
      num("max_o2_voltage", "V", 0, 255, B),
      num("max_o2_current", "mA", 0, 255, C),
      num("max_map", "kPa", 0, 2550, (d) => D(d) * 10),
    ],
  ),
);
add(
  single(
    0x50,
    "max_maf",
    { mn: "MAF мэдрэгчийн хамгийн их утга", en: "Maximum air flow rate from MAF sensor" },
    1,
    "g/s",
    0,
    2550,
    (d) => A(d) * 10,
  ),
);
add(enumPid(0x51, "fuel_type", { mn: "Түлшний төрөл", en: "Fuel type" }, FUEL_TYPE));
add(
  single(
    0x52,
    "ethanol_percent",
    { mn: "Этанолын агууламж", en: "Ethanol fuel percentage" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  single(
    0x53,
    "abs_evap_vapor_pressure",
    { mn: "Ууршилтын системийн абсолют даралт", en: "Absolute evap system vapor pressure" },
    2,
    "kPa",
    0,
    327.675,
    (d) => AB(d) / 200,
  ),
);
add(
  single(
    0x54,
    "evap_vapor_pressure_wide",
    { mn: "Ууршилтын системийн уурын даралт (өргөн)", en: "Evap system vapor pressure (wide range)" },
    2,
    "Pa",
    -32768,
    32767,
    (d) => s16(AB(d)),
  ),
);
const SECONDARY_TRIMS: [number, string, LocalizedName][] = [
  [
    0x55,
    "stft_secondary_b1_b3",
    { mn: "Хоёрдогч O2-ийн богино засвар — эгнээ 1, 3", en: "Short term secondary O2 trim — banks 1 and 3" },
  ],
  [
    0x56,
    "ltft_secondary_b1_b3",
    { mn: "Хоёрдогч O2-ийн урт засвар — эгнээ 1, 3", en: "Long term secondary O2 trim — banks 1 and 3" },
  ],
  [
    0x57,
    "stft_secondary_b2_b4",
    { mn: "Хоёрдогч O2-ийн богино засвар — эгнээ 2, 4", en: "Short term secondary O2 trim — banks 2 and 4" },
  ],
  [
    0x58,
    "ltft_secondary_b2_b4",
    { mn: "Хоёрдогч O2-ийн урт засвар — эгнээ 2, 4", en: "Long term secondary O2 trim — banks 2 and 4" },
  ],
];
for (const [pid, key, name] of SECONDARY_TRIMS) {
  add(
    numeric(pid, key, name, 2, [
      num("bank_a", "%", -100, 99.21875, (d) => trim(A(d))),
      num("bank_b", "%", -100, 99.21875, (d) => trim(B(d))),
    ]),
  );
}
add(
  single(
    0x59,
    "fuel_rail_abs_pressure",
    { mn: "Түлшний рампын абсолют даралт", en: "Fuel rail absolute pressure" },
    2,
    "kPa",
    0,
    655350,
    (d) => 10 * AB(d),
  ),
);
add(
  single(
    0x5a,
    "relative_accelerator_pedal",
    { mn: "Хурдасгуурын дөрөөний харьцангуй байрлал", en: "Relative accelerator pedal position" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  single(
    0x5b,
    "hybrid_battery_remaining",
    { mn: "Гибрид батарейн үлдэгдэл цэнэг", en: "Hybrid battery pack remaining life" },
    1,
    "%",
    0,
    100,
    percent,
  ),
);
add(
  single(
    0x5c,
    "engine_oil_temp",
    { mn: "Хөдөлгүүрийн тосны температур", en: "Engine oil temperature" },
    1,
    "°C",
    -40,
    215,
    temp,
  ),
);
add(
  single(
    0x5d,
    "fuel_injection_timing",
    { mn: "Түлш шахах хугацаа", en: "Fuel injection timing" },
    2,
    "°",
    -210,
    65535 / 128 - 210,
    (d) => AB(d) / 128 - 210,
  ),
);
add(
  single(
    0x5e,
    "engine_fuel_rate",
    { mn: "Хөдөлгүүрийн түлшний зарцуулалт", en: "Engine fuel rate" },
    2,
    "L/h",
    0,
    3276.75,
    (d) => AB(d) / 20,
  ),
);
add(
  single(
    0x61,
    "driver_demand_torque",
    { mn: "Жолоочийн шаардсан эргүүлэх момент", en: "Driver's demand engine torque" },
    1,
    "%",
    -125,
    130,
    (d) => A(d) - 125,
  ),
);
add(
  single(
    0x62,
    "actual_torque",
    { mn: "Хөдөлгүүрийн бодит эргүүлэх момент", en: "Actual engine torque" },
    1,
    "%",
    -125,
    130,
    (d) => A(d) - 125,
  ),
);
add(
  single(
    0x63,
    "reference_torque",
    { mn: "Хөдөлгүүрийн жишиг эргүүлэх момент", en: "Engine reference torque" },
    2,
    "Nm",
    0,
    65535,
    AB,
  ),
);
add(
  single(
    0xa6,
    "odometer",
    { mn: "Одометр", en: "Odometer" },
    4,
    "km",
    0,
    429496729.5,
    (d) => (A(d) * 2 ** 24 + B(d) * 2 ** 16 + C(d) * 256 + D(d)) / 10,
  ),
);

export const PID_DEFINITIONS: Readonly<Record<number, PidDefinition>> = Object.freeze(
  Object.fromEntries(defs.map((d) => [d.pid, d])),
);

// -- decoding -----------------------------------------------------------------------------------

/** PIDs (base+1 .. base+0x20) flagged in a 4-byte supported-PID bitmap. */
export function decodeSupportedPids(base: number, bitmap: Uint8Array): number[] {
  if (base % 0x20 !== 0 || base < 0 || base > 0xe0) throw new RangeError(`invalid bitmap base ${base}`);
  if (bitmap.length < 4) throw new RangeError("supported-PID bitmap is 4 bytes");
  const out: number[] = [];
  for (let i = 0; i < 32; i++) {
    if (((bitmap[i >> 3] as number) >> (7 - (i & 7))) & 1) out.push(base + i + 1);
  }
  return out;
}

export interface DecodedPid {
  pid: number;
  key: string;
  name: LocalizedName;
  fields: DecodedField[];
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Decodes the data bytes of one Mode 01 PID. Unknown PIDs are returned raw. */
export function decodePid(pid: number, data: Uint8Array): DecodedPid {
  const def = PID_DEFINITIONS[pid];
  if (!def) {
    const key = `pid_${pid.toString(16).padStart(2, "0")}`;
    return {
      pid,
      key,
      name: { mn: `PID ${key.slice(4).toUpperCase()}`, en: `PID ${key.slice(4).toUpperCase()}` },
      fields: [{ key: "raw", value: hex(data), unit: "raw" }],
    };
  }
  if (data.length < def.bytes)
    throw new RangeError(`PID ${pid.toString(16)} needs ${def.bytes} bytes, got ${data.length}`);
  return { pid, key: def.key, name: def.name, fields: def.decode(data.subarray(0, def.bytes)) };
}

/**
 * Decodes a Mode 01 response payload (`41 <pid> <data> [<pid> <data> ...]`); CAN ECUs answer up to
 * 6 PIDs in one response. An unknown PID stops parsing and is returned with the remaining bytes raw.
 */
export function decodeMode01Response(payload: Uint8Array): DecodedPid[] {
  if (payload[0] !== 0x41 || payload.length < 2) throw new RangeError("not a Mode 01 response");
  const out: DecodedPid[] = [];
  let i = 1;
  while (i < payload.length) {
    const pid = payload[i] as number;
    const def = PID_DEFINITIONS[pid];
    if (!def) {
      out.push(decodePid(pid, payload.subarray(i + 1)));
      break;
    }
    out.push(decodePid(pid, payload.subarray(i + 1, i + 1 + def.bytes)));
    i += 1 + def.bytes;
  }
  return out;
}

export interface DecodedFreezeFrame extends DecodedPid {
  frame: number;
}

/** Decodes a Mode 02 response (`42 <pid> <frame> <data>`). PID 02 = DTC that stored the frame. */
export function decodeMode02Response(payload: Uint8Array): DecodedFreezeFrame {
  if (payload[0] !== 0x42 || payload.length < 4) throw new RangeError("not a Mode 02 response");
  const pid = payload[1] as number;
  const frame = payload[2] as number;
  const data = payload.subarray(3);
  if (pid === 0x02) {
    return {
      pid,
      frame,
      key: "freeze_frame_dtc",
      name: { mn: "Freeze frame үүсгэсэн алдааны код", en: "DTC that caused the freeze frame" },
      fields: [{ key: "value", value: decodeDtc(data.subarray(0, 2)), unit: "dtc" }],
    };
  }
  return { frame, ...decodePid(pid, data) };
}

/** Collects all supported PIDs from `41 00/20/40...` responses (any number of ECUs). */
export function supportedPidsFromResponses(payloads: Uint8Array[]): Set<number> {
  const set = new Set<number>();
  for (const p of payloads) {
    if (p[0] !== 0x41 || p.length < 6) continue;
    const base = p[1] as number;
    if (base % 0x20 !== 0) continue;
    for (const pid of decodeSupportedPids(base, p.subarray(2, 6))) set.add(pid);
  }
  return set;
}
