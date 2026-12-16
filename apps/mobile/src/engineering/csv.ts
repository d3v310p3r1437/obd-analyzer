// CSV export of live data (engineer mode, P2-09). Pure functions; the app writes the text to a
// cache file and opens the share sheet. The input carries no vehicle data, so no VIN can leak.

import type { RecordedSample, Series } from "../live/live-store";

export interface CsvColumnInfo {
  /** PID name in the user's language. */
  name: string;
  unit: string;
}

export interface CsvOptions {
  /** Name and unit of one numeric field of a PID. */
  describe(pid: number, field: string): CsvColumnInfo;
  /** Time zero for `elapsed_ms` (recording start). Default: the first sample. */
  startedAt?: number;
  /** Prefix a UTF-8 byte order mark so Excel shows Cyrillic names. Default true. */
  bom?: boolean;
}

const LINE_END = "\r\n";
// OWASP CSV injection: spreadsheets treat cells starting with these as formulas.
const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

/** One RFC 4180 cell. Text that a spreadsheet would run as a formula is prefixed with `'`. */
export function csvCell(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  const text = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function pidHex(pid: number): string {
  return pid.toString(16).toUpperCase().padStart(2, "0");
}

interface Column {
  key: string;
  ecu: string;
  pid: number;
  field: string;
}

function compareColumns(a: Column, b: Column): number {
  if (a.ecu !== b.ecu) return a.ecu < b.ecu ? -1 : 1;
  if (a.pid !== b.pid) return a.pid - b.pid;
  return a.field < b.field ? -1 : a.field > b.field ? 1 : 0;
}

/**
 * Wide CSV: `time_iso` (ISO 8601, UTC), `elapsed_ms`, then one column per ECU/PID/field labelled
 * "<ECU> <PID hex> <name>[ <field>] [<unit>]". One row per timestamp; missing values are empty.
 */
export function buildCsv(samples: readonly RecordedSample[], opts: CsvOptions): string {
  const valid = samples.filter((s) => Number.isFinite(s.t));
  const columns = new Map<string, Column>();
  const rows = new Map<number, Map<string, number>>();
  for (const s of valid) {
    const key = `${s.ecu}\u0000${s.pid}\u0000${s.field}`;
    if (!columns.has(key)) columns.set(key, { key, ecu: s.ecu, pid: s.pid, field: s.field });
    let row = rows.get(s.t);
    if (!row) rows.set(s.t, (row = new Map()));
    row.set(key, s.value);
  }
  const ordered = [...columns.values()].sort(compareColumns);
  const times = [...rows.keys()].sort((a, b) => a - b);
  const t0 = opts.startedAt ?? times[0] ?? 0;

  const header = [
    "time_iso",
    "elapsed_ms",
    ...ordered.map((c) => {
      const { name, unit } = opts.describe(c.pid, c.field);
      const field = c.field === "value" ? "" : ` ${c.field}`;
      const unitPart = unit ? ` [${unit}]` : "";
      return `${c.ecu} ${pidHex(c.pid)} ${name}${field}${unitPart}`;
    }),
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const t of times) {
    const row = rows.get(t);
    const cells: (string | number | null)[] = [
      new Date(t).toISOString(),
      Math.round(t - t0),
      ...ordered.map((c) => row?.get(c.key) ?? null),
    ];
    lines.push(cells.map(csvCell).join(","));
  }
  return `${opts.bom === false ? "" : "﻿"}${lines.join(LINE_END)}${LINE_END}`;
}

/** Live ring buffers (keys `${ecu}:${pid}:${field}`) as samples, e.g. to export what is on screen. */
export function seriesToSamples(series: Readonly<Record<string, Series>>): RecordedSample[] {
  const out: RecordedSample[] = [];
  for (const [key, s] of Object.entries(series)) {
    const [ecu, pidText, field] = key.split(":");
    const pid = Number(pidText);
    if (!ecu || !field || !Number.isInteger(pid)) continue;
    s.t.forEach((t, i) => {
      const value = s.v[i];
      if (value !== undefined) out.push({ t, ecu, pid, field, value });
    });
  }
  return out;
}

/** Cache file name for a CSV export; contains only a timestamp, never vehicle data. */
export function csvFileName(prefix: "recording" | "live", at: number): string {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
  return `obda-${prefix}-${stamp}.csv`;
}
