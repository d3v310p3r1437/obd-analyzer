/**
 * Planned TimescaleDB schema for telemetry and alerts (PLAN §4.1, §7 `TelemetryPoint` hypertable) —
 * documentation until hosting is decided (docs/OWNER-ACTIONS.md): nothing runs it yet, and the
 * TimescaleDB adapter of `TelemetryStore`/`AlertStore` (src/ports/devices.ts) is still to be written.
 * Same text as `sql/001_telemetry_timescale.sql`; a test keeps them equal.
 *
 * Notes for the adapter:
 * - Every query filters by (device_id, binding_id): telemetry of an earlier owner is never readable.
 * - Paging is keyset on (ts, seq), never OFFSET. Values are always bound parameters.
 * - The retention policy below mirrors TELEMETRY_RETENTION_DAYS' default (90 days, SECURITY.md §6); if the
 *   owner changes it, change both. `TelemetryService.purgeExpired` also deletes alerts.
 * - Compression is left out on purpose: withdrawing location consent UPDATEs old rows.
 */
export const TELEMETRY_TIMESCALE_SQL = `CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE TABLE IF NOT EXISTS device_telemetry (
  device_id text NOT NULL,
  binding_id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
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

SELECT add_retention_policy('device_telemetry', INTERVAL '90 days', if_not_exists => TRUE);

CREATE TABLE IF NOT EXISTS device_alerts (
  id uuid PRIMARY KEY,
  device_id text NOT NULL,
  binding_id uuid NOT NULL,
  user_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  type text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  details jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS device_alerts_binding ON device_alerts (device_id, binding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS device_alerts_created ON device_alerts (created_at);

CREATE TABLE IF NOT EXISTS device_alert_state (
  device_id text NOT NULL,
  binding_id uuid NOT NULL,
  state jsonb NOT NULL,
  PRIMARY KEY (device_id, binding_id)
);
`;
