import { z } from "zod";
import {
  ALERT_TYPES,
  type AlertDetails,
  type AlertRecord,
  type AlertState,
  type AlertStore,
  DEVICE_STATUSES,
  type DeviceBinding,
  type DeviceCertificateInfo,
  type DeviceRecord,
  type DeviceRepository,
  type NewTelemetryPoint,
  POWER_STATES,
  type TelemetryPoint,
  type TelemetryRangeQuery,
  type TelemetryStore,
} from "../../ports/devices.js";
import type { SqlClient } from "../../ports/sql.js";

/**
 * PostgreSQL / TimescaleDB adapters of the device ports (DEVICE_STORE=postgres). Tables come from
 * src/adapters/postgres/migrations.ts. Rules:
 * - Every value is a bound parameter; the SQL text is built only from the constant column lists below.
 * - Times are epoch milliseconds in the ports and `timestamptz` in the tables.
 * - Telemetry and alert queries always filter by (device_id, binding_id), so an earlier owner's rows are
 *   never returned for a later binding.
 * - Rows are checked with zod on the way out, like any other external data.
 */

/** `$n` (epoch ms, bigint) → timestamptz. Division by a numeric keeps it exact to the millisecond. */
export const toTs = (n: number) => `to_timestamp($${n}::bigint / 1000.0)`;
/** timestamptz column → epoch ms (bigint, returned by `pg` as a string). */
export const fromTs = (column: string) => `(extract(epoch FROM ${column}) * 1000)::bigint AS ${column}`;

export const msSchema = z.coerce
  .number()
  .int()
  .refine((n) => Number.isSafeInteger(n), "not a safe integer");
const msOrNull = msSchema.nullable();

// --- devices ------------------------------------------------------------------------------------------

/** Column order of the `devices` table as written by INSERT/UPDATE; `ts` columns hold epoch ms. */
const DEVICE_COLUMNS: readonly { name: string; ts: boolean }[] = [
  { name: "id", ts: false },
  { name: "hardware_rev", ts: false },
  { name: "firmware_version", ts: false },
  { name: "status", ts: false },
  { name: "claim_code_hash", ts: false },
  { name: "claim_failures", ts: false },
  { name: "claim_locked_until", ts: true },
  { name: "binding_id", ts: false },
  { name: "user_id", ts: false },
  { name: "vehicle_id", ts: false },
  { name: "location_consent", ts: false },
  { name: "claimed_at", ts: true },
  { name: "key_epoch", ts: false },
  { name: "cert_serial", ts: false },
  { name: "cert_fingerprint_sha256", ts: false },
  { name: "cert_not_before", ts: true },
  { name: "cert_not_after", ts: true },
  { name: "cert_issued_at", ts: true },
  { name: "created_at", ts: true },
  { name: "updated_at", ts: true },
  { name: "last_seen_at", ts: true },
  { name: "version", ts: false },
];

const DEVICE_SELECT = `SELECT ${DEVICE_COLUMNS.map((c) => (c.ts ? fromTs(c.name) : c.name)).join(", ")} FROM devices`;
const placeholder = (c: { ts: boolean }, i: number) => (c.ts ? toTs(i + 1) : `$${i + 1}`);
const DEVICE_INSERT = `INSERT INTO devices (${DEVICE_COLUMNS.map((c) => c.name).join(", ")})
  VALUES (${DEVICE_COLUMNS.map(placeholder).join(", ")}) ON CONFLICT (id) DO NOTHING`;
const DEVICE_CAS = `UPDATE devices SET ${DEVICE_COLUMNS.slice(1)
  .map((c, i) => `${c.name} = ${placeholder(c, i + 1)}`)
  .join(", ")} WHERE id = $1 AND version = $${DEVICE_COLUMNS.length + 1}`;

function deviceParams(d: DeviceRecord): unknown[] {
  const b = d.binding;
  const c = d.certificate;
  return [
    d.id,
    d.hardwareRev,
    d.firmwareVersion,
    d.status,
    d.claimCodeHash,
    d.claimFailures,
    d.claimLockedUntil,
    b?.id ?? null,
    b?.userId ?? null,
    b?.vehicleId ?? null,
    b?.locationConsent ?? null,
    b?.claimedAt ?? null,
    d.keyEpoch,
    c?.serialNumber ?? null,
    c?.fingerprintSha256 ?? null,
    c?.notBefore ?? null,
    c?.notAfter ?? null,
    c?.issuedAt ?? null,
    d.createdAt,
    d.updatedAt,
    d.lastSeenAt,
    d.version,
  ];
}

const deviceRow = z.object({
  id: z.string(),
  hardware_rev: z.string(),
  firmware_version: z.string(),
  status: z.enum(DEVICE_STATUSES),
  claim_code_hash: z.string(),
  claim_failures: z.number().int(),
  claim_locked_until: msOrNull,
  binding_id: z.string().nullable(),
  user_id: z.string().nullable(),
  vehicle_id: z.string().nullable(),
  location_consent: z.boolean().nullable(),
  claimed_at: msOrNull,
  key_epoch: z.number().int(),
  cert_serial: z.string().nullable(),
  cert_fingerprint_sha256: z.string().nullable(),
  cert_not_before: msOrNull,
  cert_not_after: msOrNull,
  cert_issued_at: msOrNull,
  created_at: msSchema,
  updated_at: msSchema,
  last_seen_at: msOrNull,
  version: z.number().int(),
});

function toDevice(raw: unknown): DeviceRecord {
  const r = deviceRow.parse(raw);
  // The table's CHECKs keep each column group all set or all null.
  let binding: DeviceBinding | null = null;
  if (
    r.binding_id !== null &&
    r.user_id !== null &&
    r.vehicle_id !== null &&
    r.location_consent !== null &&
    r.claimed_at !== null
  ) {
    binding = {
      id: r.binding_id,
      userId: r.user_id,
      vehicleId: r.vehicle_id,
      locationConsent: r.location_consent,
      claimedAt: r.claimed_at,
    };
  }
  let certificate: DeviceCertificateInfo | null = null;
  if (
    r.cert_serial !== null &&
    r.cert_fingerprint_sha256 !== null &&
    r.cert_not_before !== null &&
    r.cert_not_after !== null &&
    r.cert_issued_at !== null
  ) {
    certificate = {
      serialNumber: r.cert_serial,
      fingerprintSha256: r.cert_fingerprint_sha256,
      notBefore: r.cert_not_before,
      notAfter: r.cert_not_after,
      issuedAt: r.cert_issued_at,
    };
  }
  return {
    id: r.id,
    hardwareRev: r.hardware_rev,
    firmwareVersion: r.firmware_version,
    status: r.status,
    claimCodeHash: r.claim_code_hash,
    claimFailures: r.claim_failures,
    claimLockedUntil: r.claim_locked_until,
    binding,
    keyEpoch: r.key_epoch,
    certificate,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastSeenAt: r.last_seen_at,
    version: r.version,
  };
}

export class PgDeviceRepository implements DeviceRepository {
  constructor(private readonly db: SqlClient) {}

  async get(id: string): Promise<DeviceRecord | null> {
    const { rows } = await this.db.query(`${DEVICE_SELECT} WHERE id = $1`, [id]);
    return rows[0] === undefined ? null : toDevice(rows[0]);
  }

  async create(device: DeviceRecord): Promise<boolean> {
    const r = await this.db.query(DEVICE_INSERT, deviceParams(device));
    return r.rowCount === 1;
  }

  async compareAndSet(next: DeviceRecord, expectedVersion: number): Promise<boolean> {
    const r = await this.db.query(DEVICE_CAS, [...deviceParams(next), expectedVersion]);
    return r.rowCount === 1;
  }

  async listByUser(userId: string): Promise<DeviceRecord[]> {
    const { rows } = await this.db.query(`${DEVICE_SELECT} WHERE user_id = $1 ORDER BY id`, [userId]);
    return rows.map(toDevice);
  }

  async listBound(afterId: string | null, limit: number): Promise<DeviceRecord[]> {
    const { rows } =
      afterId === null
        ? await this.db.query(`${DEVICE_SELECT} WHERE binding_id IS NOT NULL ORDER BY id LIMIT $1`, [limit])
        : await this.db.query(
            `${DEVICE_SELECT} WHERE binding_id IS NOT NULL AND id > $1
              ORDER BY id LIMIT $2`,
            [afterId, limit],
          );
    return rows.map(toDevice);
  }

  async touch(id: string, at: number): Promise<void> {
    // GREATEST ignores NULL: the first message sets it, later ones only move it forward.
    await this.db.query(
      `UPDATE devices SET last_seen_at = GREATEST(last_seen_at, ${toTs(2)}) WHERE id = $1`,
      [id, at],
    );
  }
}

// --- telemetry ----------------------------------------------------------------------------------------

const TELEMETRY_SELECT = `SELECT device_id, binding_id, seq, ${fromTs("ts")}, ${fromTs("received_at")},
  power_state, battery_mv, ignition, lat_e7, lon_e7, speed_kmh, dtcs, motion, coolant_c
  FROM device_telemetry`;

const telemetryRow = z.object({
  device_id: z.string(),
  binding_id: z.string(),
  seq: msSchema,
  ts: msSchema,
  received_at: msSchema,
  power_state: z.enum(POWER_STATES),
  battery_mv: z.number().int(),
  ignition: z.boolean(),
  lat_e7: z.number().int().nullable(),
  lon_e7: z.number().int().nullable(),
  speed_kmh: z.number().int().nullable(),
  dtcs: z.array(z.string()).nullable(),
  motion: z.boolean().nullable(),
  coolant_c: z.number().int().nullable(),
});

function toPoint(raw: unknown): TelemetryPoint {
  const r = telemetryRow.parse(raw);
  return {
    deviceId: r.device_id,
    bindingId: r.binding_id,
    seq: r.seq,
    ts: r.ts,
    receivedAt: r.received_at,
    powerState: r.power_state,
    batteryMv: r.battery_mv,
    ignition: r.ignition,
    latE7: r.lat_e7,
    lonE7: r.lon_e7,
    speedKmh: r.speed_kmh,
    dtcs: r.dtcs,
    motion: r.motion,
    coolantC: r.coolant_c,
  };
}

const RANGE_WHERE = `WHERE device_id = $1 AND binding_id = $2 AND ts >= ${toTs(3)} AND ts < ${toTs(4)}`;

export class PgTelemetryStore implements TelemetryStore {
  constructor(private readonly db: SqlClient) {}

  async append(point: NewTelemetryPoint): Promise<TelemetryPoint> {
    const { rows } = await this.db.query(
      `INSERT INTO device_telemetry (device_id, binding_id, ts, received_at, power_state, battery_mv, ignition,
         lat_e7, lon_e7, speed_kmh, dtcs, motion, coolant_c)
       VALUES ($1, $2, ${toTs(3)}, ${toTs(4)}, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING seq`,
      [
        point.deviceId,
        point.bindingId,
        point.ts,
        point.receivedAt,
        point.powerState,
        point.batteryMv,
        point.ignition,
        point.latE7,
        point.lonE7,
        point.speedKmh,
        point.dtcs,
        point.motion,
        point.coolantC,
      ],
    );
    const { seq } = z.object({ seq: msSchema }).parse(rows[0]);
    return { ...point, dtcs: point.dtcs === null ? null : [...point.dtcs], seq };
  }

  async latest(deviceId: string, bindingId: string): Promise<TelemetryPoint | null> {
    const { rows } = await this.db.query(
      `${TELEMETRY_SELECT} WHERE device_id = $1 AND binding_id = $2 ORDER BY ts DESC, seq DESC LIMIT 1`,
      [deviceId, bindingId],
    );
    return rows[0] === undefined ? null : toPoint(rows[0]);
  }

  async range(q: TelemetryRangeQuery): Promise<TelemetryPoint[]> {
    const { rows } =
      q.after === null
        ? await this.db.query(`${TELEMETRY_SELECT} ${RANGE_WHERE} ORDER BY ts, seq LIMIT $5`, [
            q.deviceId,
            q.bindingId,
            q.from,
            q.to,
            q.limit,
          ])
        : await this.db.query(
            `${TELEMETRY_SELECT} ${RANGE_WHERE} AND (ts, seq) > (${toTs(5)}, $6::bigint)
             ORDER BY ts, seq LIMIT $7`,
            [q.deviceId, q.bindingId, q.from, q.to, q.after.ts, q.after.seq, q.limit],
          );
    return rows.map(toPoint);
  }

  async clearLocation(deviceId: string, bindingId: string): Promise<void> {
    await this.db.query(
      `UPDATE device_telemetry SET lat_e7 = NULL, lon_e7 = NULL
       WHERE device_id = $1 AND binding_id = $2 AND lat_e7 IS NOT NULL`,
      [deviceId, bindingId],
    );
  }

  async deleteBinding(deviceId: string, bindingId: string): Promise<void> {
    await this.db.query("DELETE FROM device_telemetry WHERE device_id = $1 AND binding_id = $2", [
      deviceId,
      bindingId,
    ]);
  }

  async deleteOlderThan(cutoff: number): Promise<number> {
    const r = await this.db.query(`DELETE FROM device_telemetry WHERE ts < ${toTs(1)}`, [cutoff]);
    return r.rowCount ?? 0;
  }
}

// --- alerts -------------------------------------------------------------------------------------------

const alertStateSchema = z.object({
  battery: z.enum(["ok", "low", "cutoff"]),
  overheat: z.boolean(),
  dtcs: z.array(z.string()).nullable(),
  lastMotionAlertAt: msOrNull,
  lastTs: msOrNull,
  lastReceivedAt: msOrNull,
  lastPowerState: z.enum(POWER_STATES).nullable(),
  offlineAlerted: z.boolean(),
});

const alertDetailsSchema = z.strictObject({
  batteryMv: z.number().optional(),
  coolantC: z.number().optional(),
  speedKmh: z.number().optional(),
  codes: z.array(z.string()).optional(),
  lastSeenAt: z.number().optional(),
});

function toDetails(raw: unknown): AlertDetails {
  const p = alertDetailsSchema.parse(raw);
  const out: AlertDetails = {};
  if (p.batteryMv !== undefined) out.batteryMv = p.batteryMv;
  if (p.coolantC !== undefined) out.coolantC = p.coolantC;
  if (p.speedKmh !== undefined) out.speedKmh = p.speedKmh;
  if (p.codes !== undefined) out.codes = p.codes;
  if (p.lastSeenAt !== undefined) out.lastSeenAt = p.lastSeenAt;
  return out;
}

const alertRow = z.object({
  id: z.string(),
  device_id: z.string(),
  binding_id: z.string(),
  user_id: z.string(),
  vehicle_id: z.string(),
  type: z.enum(ALERT_TYPES),
  severity: z.enum(["info", "warning", "critical"]),
  at: msSchema,
  created_at: msSchema,
  details: z.unknown(),
});

function toAlert(raw: unknown): AlertRecord {
  const r = alertRow.parse(raw);
  return {
    id: r.id,
    deviceId: r.device_id,
    bindingId: r.binding_id,
    userId: r.user_id,
    vehicleId: r.vehicle_id,
    type: r.type,
    severity: r.severity,
    at: r.at,
    createdAt: r.created_at,
    details: toDetails(r.details),
  };
}

export class PgAlertStore implements AlertStore {
  constructor(private readonly db: SqlClient) {}

  async getState(deviceId: string, bindingId: string): Promise<AlertState | null> {
    const { rows } = await this.db.query(
      "SELECT state FROM device_alert_state WHERE device_id = $1 AND binding_id = $2",
      [deviceId, bindingId],
    );
    if (rows[0] === undefined) return null;
    return alertStateSchema.parse(z.object({ state: z.unknown() }).parse(rows[0]).state);
  }

  async putState(deviceId: string, bindingId: string, state: AlertState): Promise<void> {
    await this.db.query(
      `INSERT INTO device_alert_state (device_id, binding_id, state) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (device_id, binding_id) DO UPDATE SET state = EXCLUDED.state`,
      [deviceId, bindingId, JSON.stringify(state)],
    );
  }

  async append(alert: AlertRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO device_alerts (id, device_id, binding_id, user_id, vehicle_id, type, severity, at, created_at,
         details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, ${toTs(8)}, ${toTs(9)}, $10::jsonb)`,
      [
        alert.id,
        alert.deviceId,
        alert.bindingId,
        alert.userId,
        alert.vehicleId,
        alert.type,
        alert.severity,
        alert.at,
        alert.createdAt,
        JSON.stringify(alert.details),
      ],
    );
  }

  async list(deviceId: string, bindingId: string, limit: number): Promise<AlertRecord[]> {
    const { rows } = await this.db.query(
      `SELECT id, device_id, binding_id, user_id, vehicle_id, type, severity, ${fromTs("at")},
         ${fromTs("created_at")}, details
       FROM device_alerts WHERE device_id = $1 AND binding_id = $2 ORDER BY seq DESC LIMIT $3`,
      [deviceId, bindingId, limit],
    );
    return rows.map(toAlert);
  }

  async deleteBinding(deviceId: string, bindingId: string): Promise<void> {
    await this.db.query("DELETE FROM device_alert_state WHERE device_id = $1 AND binding_id = $2", [
      deviceId,
      bindingId,
    ]);
    await this.db.query("DELETE FROM device_alerts WHERE device_id = $1 AND binding_id = $2", [
      deviceId,
      bindingId,
    ]);
  }

  async deleteOlderThan(cutoff: number): Promise<number> {
    const r = await this.db.query(`DELETE FROM device_alerts WHERE created_at < ${toTs(1)}`, [cutoff]);
    return r.rowCount ?? 0;
  }
}

/** The three device stores on one connection pool. */
export function createPgDeviceStores(db: SqlClient): {
  devices: PgDeviceRepository;
  telemetry: PgTelemetryStore;
  alerts: PgAlertStore;
} {
  return {
    devices: new PgDeviceRepository(db),
    telemetry: new PgTelemetryStore(db),
    alerts: new PgAlertStore(db),
  };
}
