/**
 * TimescaleDB schema for telemetry and alerts (PLAN §4.1, §7 `TelemetryPoint` hypertable): migration
 * `001_telemetry_timescale`, run by src/adapters/postgres/migrations.ts when DEVICE_STORE=postgres. Same text
 * as `sql/001_telemetry_timescale.sql`; a test keeps them equal.
 *
 * Notes:
 * - Every query filters by (device_id, binding_id): telemetry of an earlier owner is never readable.
 * - Paging is keyset on (ts, seq), never OFFSET. Values are always bound parameters.
 * - `seq` comes from a plain sequence (not an identity column) so the table can be a hypertable.
 * - No TimescaleDB retention policy: the retention job (`TelemetryService.purgeExpired`, run by the
 *   scheduler) deletes by TELEMETRY_RETENTION_DAYS, so the setting is the single source (SECURITY.md §6).
 * - Compression is left out on purpose: withdrawing location consent UPDATEs old rows.
 */
export const TELEMETRY_TIMESCALE_SQL = `CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE SEQUENCE IF NOT EXISTS device_telemetry_seq;

CREATE TABLE IF NOT EXISTS device_telemetry (
  device_id text NOT NULL,
  binding_id uuid NOT NULL,
  seq bigint NOT NULL DEFAULT nextval('device_telemetry_seq'),
  ts timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  power_state text NOT NULL CHECK (power_state IN ('DRIVING', 'STANDBY', 'SLEEP', 'LOW_BATT', 'CUTOFF')),
  battery_mv integer NOT NULL CHECK (battery_mv BETWEEN 0 AND 40000),
  ignition boolean NOT NULL,
  lat_e7 integer CHECK (lat_e7 BETWEEN -900000000 AND 900000000),
  lon_e7 integer CHECK (lon_e7 BETWEEN -1800000000 AND 1800000000),
  speed_kmh smallint CHECK (speed_kmh BETWEEN 0 AND 400),
  dtcs text[],
  motion boolean,
  coolant_c smallint CHECK (coolant_c BETWEEN -40 AND 215),
  CHECK ((lat_e7 IS NULL) = (lon_e7 IS NULL)),
  PRIMARY KEY (device_id, binding_id, ts, seq)
);

SELECT create_hypertable('device_telemetry', 'ts', chunk_time_interval => INTERVAL '1 day', if_not_exists => TRUE);

CREATE INDEX IF NOT EXISTS device_telemetry_latest
  ON device_telemetry (device_id, binding_id, ts DESC, seq DESC);

CREATE TABLE IF NOT EXISTS device_alerts (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  device_id text NOT NULL,
  binding_id uuid NOT NULL,
  user_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('battery_low', 'battery_cutoff', 'battery_disconnected',
    'motion_while_parked', 'new_dtc', 'overheat', 'device_offline')),
  severity text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  details jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS device_alerts_binding ON device_alerts (device_id, binding_id, seq DESC);
CREATE INDEX IF NOT EXISTS device_alerts_created ON device_alerts (created_at);

CREATE TABLE IF NOT EXISTS device_alert_state (
  device_id text NOT NULL,
  binding_id uuid NOT NULL,
  state jsonb NOT NULL,
  PRIMARY KEY (device_id, binding_id)
);
`;

const TIMESCALE_EXTENSION_LINE = "CREATE EXTENSION IF NOT EXISTS timescaledb;\n";
const HYPERTABLE_LINE =
  "SELECT create_hypertable('device_telemetry', 'ts', chunk_time_interval => INTERVAL '1 day', if_not_exists => TRUE);\n";

function withoutTimescale(sql: string): string {
  if (!sql.includes(TIMESCALE_EXTENSION_LINE) || !sql.includes(HYPERTABLE_LINE)) {
    throw new Error("001_telemetry_timescale changed: update the plain PostgreSQL variant");
  }
  return sql.replace(TIMESCALE_EXTENSION_LINE, "").replace(HYPERTABLE_LINE, "");
}

/**
 * The same schema on a PostgreSQL without TimescaleDB (Supabase on Postgres 17 no longer offers it; see
 * docs/deploy/pilot-free-cloud.md): `device_telemetry` is a plain table with the same columns, keys and
 * indexes. No query uses a TimescaleDB function, and retention is the job's DELETE either way. The migration
 * runner picks this text only when `timescaledb` is not in `pg_available_extensions`.
 */
export const TELEMETRY_PLAIN_SQL = withoutTimescale(TELEMETRY_TIMESCALE_SQL);
