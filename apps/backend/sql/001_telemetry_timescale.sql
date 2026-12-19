CREATE EXTENSION IF NOT EXISTS timescaledb;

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
