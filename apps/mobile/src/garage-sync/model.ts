// Pure rules of the garage ↔ server sync (P2-07 `/v1/sync`). No I/O: the engine (garage-sync.ts) feeds
// local vehicles, the last synced server state and server records through these functions.
//
// Privacy: the full VIN goes to the server only for a vehicle whose `shareVin` is true (the user opted in
// on the vehicle screen). The server keeps it hashed + masked and never sends it back.

import { maskVin } from "@obda/core";
import type { PushChangeBody } from "../api/endpoints";
import { type SyncRecord, syncVehicleDataSchema } from "../api/schemas";
import { type Vehicle, normalizeVehicleName } from "../store/garage";

/** What this phone last knew of a vehicle on the server. */
export interface SyncBase {
  version: number;
  name: string | null;
  vinMasked: string | null;
  /** The server's VIN is the one this phone sent for the vehicle (no need to send it again). */
  vinShared: boolean;
}

/** Things the user is told after a sync (i18n `garage.sync.notice.<code>`). */
export type SyncNoticeCode =
  /** Both sides renamed the same vehicle; the server's name was kept. */
  | "name_conflict"
  /** A vehicle with unsynced changes was deleted on another device; it was removed here too. */
  | "deleted_remotely"
  /** Another vehicle in this account already has this VIN; VIN sharing was switched off for this one. */
  | "duplicate_vin"
  /** The VIN changed on another device; VIN sharing on this phone was reset. */
  | "vin_changed_remotely"
  /** The server refused this vehicle's data. */
  | "rejected";

export interface SyncNotice {
  code: SyncNoticeCode;
  vehicleId: string;
}

/** Same rule as the server (apps/backend/src/shared/vin.ts): VIN or JDM chassis number, normalized. */
const VEHICLE_IDENTIFIER = /^[A-Z0-9][A-Z0-9-]{3,19}$/;

export function shareableVin(vin: string | null): string | null {
  if (vin === null) return null;
  const normalized = vin.trim().replace(/\s+/g, "").toUpperCase();
  return VEHICLE_IDENTIFIER.test(normalized) ? normalized : null;
}

/** Fields of a server vehicle the app uses; null when the record is not a vehicle or its data is malformed. */
export function remoteVehicleOf(
  record: SyncRecord,
): { name: string | null; vinMasked: string | null } | null {
  if (record.kind !== "vehicle" || record.deleted) return null;
  const parsed = syncVehicleDataSchema.safeParse(record.data);
  if (!parsed.success) return null;
  return { name: normalizeVehicleName(parsed.data.name), vinMasked: parsed.data.vinMasked };
}

/**
 * The change to push for a local vehicle, or null when the server already has it. Only fields that changed
 * since `base` are sent (absent = the server keeps its value), so a field edited on another device is not
 * overwritten by this phone's older copy.
 */
export function pushChangeFor(vehicle: Vehicle, base: SyncBase | null): PushChangeBody | null {
  const vin = vehicle.shareVin === true ? shareableVin(vehicle.vin) : null;
  if (base === null) {
    return {
      kind: "vehicle",
      id: vehicle.id,
      baseVersion: null,
      deleted: false,
      data: { name: vehicle.name, ...(vin !== null ? { vin } : {}) },
    };
  }
  const data: { name?: string | null; vin?: string | null } = {};
  if (vehicle.name !== base.name) data.name = vehicle.name;
  if (vin !== null && !base.vinShared) data.vin = vin;
  if (vehicle.shareVin === false && base.vinMasked !== null) data.vin = null;
  if (Object.keys(data).length === 0) return null;
  return { kind: "vehicle", id: vehicle.id, baseVersion: base.version, deleted: false, data };
}

/** The delete to push for a vehicle removed on this phone that the server still has. */
export function pushDeleteFor(id: string, base: SyncBase): PushChangeBody {
  return { kind: "vehicle", id, baseVersion: base.version, deleted: true };
}

/** The new base after the server applied `change` (or found it already applied) at `version`. */
export function baseAfterPush(base: SyncBase | null, change: PushChangeBody, version: number): SyncBase {
  const data = change.data ?? {};
  const prev: SyncBase = base ?? { version, name: null, vinMasked: null, vinShared: false };
  const next: SyncBase = { ...prev, version };
  if (data.name !== undefined) next.name = data.name;
  if (data.vin === null) {
    next.vinMasked = null;
    next.vinShared = false;
  } else if (data.vin !== undefined) {
    // The server's mask is learned at the next pull (same version: taken over without a notice).
    next.vinMasked = maskVin(data.vin);
    next.vinShared = true;
  }
  return next;
}

export interface MergeResult {
  /** The local vehicle after the merge; null = remove it from the phone. */
  vehicle: Vehicle | null;
  /** null = forget the server state (the record is gone). */
  base: SyncBase | null;
  notices: SyncNoticeCode[];
}

/**
 * Applies a server record to the local copy (three-way, per field, with `base` as the common ancestor):
 * - a field changed only on one side keeps that side's value; changed on both sides → the server wins and
 *   the user is told (`name_conflict`);
 * - deleted on the server → removed here too, also when it had unsynced edits (`deleted_remotely`);
 * - deleted here but changed on the server → stays deleted (the delete is pushed again at the new version);
 * - a server record this phone already has (same or older version) only refreshes the server's VIN mask.
 */
export function mergeRemote(local: Vehicle | null, base: SyncBase | null, record: SyncRecord): MergeResult {
  if (record.deleted) {
    const edited = local !== null && (base === null || pushChangeFor(local, base) !== null);
    return { vehicle: null, base: null, notices: edited && local !== null ? ["deleted_remotely"] : [] };
  }
  const remote = remoteVehicleOf(record);
  if (remote === null) return { vehicle: local, base, notices: ["rejected"] };

  // Our own write coming back (or an older one): nothing new, but learn the server's VIN mask.
  if (base !== null && record.version <= base.version) {
    if (record.version < base.version) return { vehicle: local, base, notices: [] };
    const vehicle =
      local !== null && local.vin === null && local.vinMasked !== remote.vinMasked
        ? { ...local, vinMasked: remote.vinMasked }
        : local;
    return { vehicle, base: { ...base, vinMasked: remote.vinMasked }, notices: [] };
  }

  const vinChanged = base !== null && remote.vinMasked !== base.vinMasked;
  const nextBase: SyncBase = {
    version: record.version,
    name: remote.name,
    vinMasked: remote.vinMasked,
    vinShared: base !== null && !vinChanged ? base.vinShared : false,
  };

  // Deleted on this phone, not yet pushed: keep it deleted; the delete goes out at the new version.
  if (local === null) {
    if (base !== null) return { vehicle: null, base: nextBase, notices: [] };
    // New on the server (another phone, or the claim screen): add it without a VIN.
    return {
      vehicle: { id: record.id, name: remote.name, vin: null, vinMasked: remote.vinMasked, shareVin: null },
      base: nextBase,
      notices: [],
    };
  }

  const notices: SyncNoticeCode[] = [];
  let name = local.name;
  const localRenamed = base === null ? local.name !== remote.name : local.name !== base.name;
  const remoteRenamed = base === null ? false : remote.name !== base.name;
  if (!localRenamed) name = remote.name;
  else if (remoteRenamed && local.name !== remote.name) {
    name = remote.name;
    notices.push("name_conflict");
  }

  let shareVin = local.shareVin;
  // Someone else changed or cleared the VIN: stop pushing ours until the user decides again (no ping-pong).
  if (vinChanged && local.shareVin !== null) {
    shareVin = null;
    notices.push("vin_changed_remotely");
  }
  const vinMasked = local.vin !== null ? maskVin(local.vin) : remote.vinMasked;
  return { vehicle: { ...local, name, shareVin, vinMasked }, base: nextBase, notices };
}
