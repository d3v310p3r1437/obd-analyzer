// Builds the AI diagnosis request (PLAN §6.4) from what the app already holds: read codes, freeze frames,
// recent live data, the vehicle (never its VIN, CLAUDE.md rule 6) and the user's own symptom text.
// Pure: no stores, no I/O.

import type { DecodedField, DecodedPid, DtcKind, FreezeFrame, PidSample } from "@obda/core";
import { DTC_CODE_RE } from "@obda/dtc-kb";
import {
  MAX_DTCS,
  MAX_SYMPTOMS_CHARS,
  cleanUserText,
  diagnosisRequestSchema,
  scrubPersonalData,
  type DiagnosisRequest,
  type DiagnosisRequestInput,
} from "@obda/diag-ai";

/** The request schema accepts at most 64 values per list. */
export const MAX_PID_VALUES = 64;
/** Live samples older than this are not "recent" and are left out. */
export const LIVE_DATA_MAX_AGE_MS = 120_000;

const NAME_MAX = 64;
const UNIT_MAX = 16;
const KIND_ORDER: readonly DtcKind[] = ["stored", "pending", "permanent"];

type PidValue = NonNullable<DiagnosisRequestInput["live_data"]>[number];
type VehicleInput = NonNullable<DiagnosisRequestInput["vehicle"]>;

/**
 * Vehicle facts the request may carry. Deliberately no VIN, chassis number or user-given name: only
 * these fields are copied, whatever else the object holds.
 */
export interface VehicleInfo {
  make?: string;
  model?: string;
  year?: number;
  fuel?: VehicleInput["fuel"];
  odometerKm?: number;
}

export interface ReadCode {
  code: string;
  kind: DtcKind;
}

export interface DiagnosisInput {
  /** The code whose detail screen opened the assistant; always sent first. */
  selectedCode: string;
  /** Every code read from the vehicle (any order, duplicates allowed). */
  readCodes: readonly ReadCode[];
  /** Send the other read codes too (they often share a cause). */
  includeOtherCodes: boolean;
  freezeFrames: readonly FreezeFrame[];
  liveSamples: readonly PidSample[];
  vehicle?: VehicleInfo | null;
  symptoms?: string;
  locale: "mn" | "en";
  now: number;
}

export type BuildResult =
  { ok: true; request: DiagnosisRequest } | { ok: false; reason: "invalid_code" | "invalid_request" };

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function pidLabel(pid: DecodedPid, field: string, fieldCount: number, locale: "mn" | "en"): string {
  const name = (locale === "en" ? pid.name.en : pid.name.mn) || pid.key;
  return clip(fieldCount > 1 ? `${name} (${field})` : name, NAME_MAX).trim();
}

/** Numeric fields of decoded PIDs as request values; text, list and empty values are skipped. */
export function pidValues(pids: readonly DecodedPid[], locale: "mn" | "en"): PidValue[] {
  const out: PidValue[] = [];
  for (const pid of pids) {
    const numeric = pid.fields.filter(
      (f): f is DecodedField & { value: number } => typeof f.value === "number" && Number.isFinite(f.value),
    );
    for (const f of numeric) {
      const name = pidLabel(pid, f.key, numeric.length, locale);
      if (name.length === 0) continue;
      const unit = clip(f.unit, UNIT_MAX).trim();
      out.push(unit.length > 0 ? { name, value: f.value, unit } : { name, value: f.value });
      if (out.length >= MAX_PID_VALUES) return out;
    }
  }
  return out;
}

function vehicleInput(v: VehicleInfo | null | undefined): VehicleInput | undefined {
  if (!v) return undefined;
  const out: VehicleInput = {};
  const make = v.make === undefined ? "" : scrubPersonalData(v.make).trim();
  const model = v.model === undefined ? "" : scrubPersonalData(v.model).trim();
  if (make) out.make = clip(make, 40);
  if (model) out.model = clip(model, 60);
  if (v.year !== undefined) out.year = v.year;
  if (v.fuel !== undefined) out.fuel = v.fuel;
  if (v.odometerKm !== undefined) out.odometer_km = Math.round(v.odometerKm);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Codes to send: the selected one first, then (optionally) the others, each once, at most MAX_DTCS. */
export function requestCodes(
  selectedCode: string,
  readCodes: readonly ReadCode[],
  includeOtherCodes: boolean,
): { code: string; status?: DtcKind }[] | null {
  const selected = selectedCode.trim().toUpperCase();
  if (!DTC_CODE_RE.test(selected)) return null;
  // The most significant kind wins when a code appears more than once (stored > pending > permanent).
  const kinds = new Map<string, DtcKind>();
  for (const kind of KIND_ORDER) {
    for (const r of readCodes) {
      const code = r.code.trim().toUpperCase();
      if (r.kind === kind && DTC_CODE_RE.test(code) && !kinds.has(code)) kinds.set(code, kind);
    }
  }
  const withStatus = (code: string) => {
    const status = kinds.get(code);
    return status ? { code, status } : { code };
  };
  const out = [withStatus(selected)];
  if (includeOtherCodes) {
    for (const code of kinds.keys()) {
      if (out.length >= MAX_DTCS) break;
      if (code !== selected) out.push(withStatus(code));
    }
  }
  return out;
}

/**
 * The request for `/v1/ai/diagnose` or the on-device knowledge base. Freeze frames are those stored for
 * the sent codes; live data only samples younger than LIVE_DATA_MAX_AGE_MS. Personal data is scrubbed
 * from the symptom text (VINs, e-mail, phone numbers) and the result is checked with the shared zod schema.
 */
export function buildDiagnosisRequest(input: DiagnosisInput): BuildResult {
  const dtcs = requestCodes(input.selectedCode, input.readCodes, input.includeOtherCodes);
  if (!dtcs) return { ok: false, reason: "invalid_code" };
  const sent = new Set(dtcs.map((d) => d.code));

  const frames = input.freezeFrames.filter((f) => f.dtc !== null && sent.has(f.dtc.toUpperCase()));
  const freeze = pidValues(
    frames.flatMap((f) => f.pids),
    input.locale,
  );

  const recent = input.liveSamples
    .filter((s) => input.now - s.t >= 0 && input.now - s.t <= LIVE_DATA_MAX_AGE_MS)
    .sort((a, b) => b.t - a.t);
  const seen = new Set<string>();
  const latest = recent.filter((s) => {
    const key = `${s.ecu}:${s.pid.pid}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const live = pidValues(
    latest.map((s) => s.pid),
    input.locale,
  );

  const symptoms = scrubPersonalData(cleanUserText(input.symptoms ?? "", MAX_SYMPTOMS_CHARS)).slice(
    0,
    MAX_SYMPTOMS_CHARS,
  );
  const vehicle = vehicleInput(input.vehicle);

  const raw: DiagnosisRequestInput = {
    dtcs,
    locale: input.locale,
    ...(freeze.length > 0 ? { freeze_frame: freeze } : {}),
    ...(live.length > 0 ? { live_data: live } : {}),
    ...(vehicle ? { vehicle } : {}),
    ...(symptoms.length > 0 ? { symptoms } : {}),
  };
  const parsed = diagnosisRequestSchema.safeParse(raw);
  return parsed.success ? { ok: true, request: parsed.data } : { ok: false, reason: "invalid_request" };
}
