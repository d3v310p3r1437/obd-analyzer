/** Domain record types shared by services, ports and adapters. */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const RECORD_KINDS = ["vehicle", "report", "serviceNote"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export interface VehicleData {
  name: string | null;
  /** HMAC-SHA256 of the normalized VIN/chassis number with a server key. Never returned by the API. */
  vinHash: string | null;
  /** Last 6 characters only (`maskVin` from @obda/core). */
  vinMasked: string | null;
  /** True when the identifier is a 17-character ISO 3779 VIN; false for JDM chassis numbers. */
  vinValid17: boolean | null;
  make: string | null;
  model: string | null;
  year: number | null;
  profileId: string | null;
}

export interface ReportSummary {
  totalCodes: number;
  worstSeverity: number | null;
  mil: boolean | null;
  reportedDtcCount: number | null;
}

export interface ReportData {
  vehicleId: string | null;
  generatedAt: number;
  title: string | null;
  vinMasked: string | null;
  summary: ReportSummary;
  /** Report body (sections, KB details, freeze frames, readiness ...). VIN-like values are masked on upload. */
  content: JsonValue;
  sizeBytes: number;
}

export interface ServiceNoteData {
  vehicleId: string;
  /** Calendar date, YYYY-MM-DD. */
  date: string;
  odometerKm: number | null;
  title: string;
  notes: string | null;
  /** Cost in MNT (tögrög), whole units. */
  costMnt: number | null;
}

export interface RecordDataMap {
  vehicle: VehicleData;
  report: ReportData;
  serviceNote: ServiceNoteData;
}

/**
 * One user-owned, synchronized record. Records are namespaced by `userId`: the same `id` under two users
 * is two unrelated records, so one user can never read or overwrite another user's data by guessing ids.
 */
export interface StoredRecord<K extends RecordKind = RecordKind> {
  userId: string;
  kind: K;
  /** Client-generated UUID. */
  id: string;
  /** Starts at 1, +1 on every change (including delete). Used for optimistic concurrency. */
  version: number;
  /** Per-user change sequence number; the sync cursor. */
  seq: number;
  createdAt: number;
  updatedAt: number;
  /** Tombstone: data is null once deleted. */
  deleted: boolean;
  data: RecordDataMap[K] | null;
}
