CREATE TABLE IF NOT EXISTS devices (
  id text COLLATE "C" PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  hardware_rev text NOT NULL,
  firmware_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'suspended', 'retired')),
  claim_code_hash text NOT NULL,
  claim_failures integer NOT NULL CHECK (claim_failures >= 0),
  claim_locked_until timestamptz,
  binding_id uuid,
  user_id uuid,
  vehicle_id uuid,
  location_consent boolean,
  claimed_at timestamptz,
  key_epoch integer NOT NULL CHECK (key_epoch >= 1),
  cert_serial text,
  cert_fingerprint_sha256 text,
  cert_not_before timestamptz,
  cert_not_after timestamptz,
  cert_issued_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  last_seen_at timestamptz,
  version integer NOT NULL CHECK (version >= 1),
  CHECK (num_nulls(binding_id, user_id, vehicle_id, location_consent, claimed_at) IN (0, 5)),
  CHECK (num_nulls(cert_serial, cert_fingerprint_sha256, cert_not_before, cert_not_after, cert_issued_at) IN (0, 5))
);

CREATE UNIQUE INDEX IF NOT EXISTS devices_binding ON devices (binding_id) WHERE binding_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS devices_user ON devices (user_id, id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS devices_bound ON devices (id) WHERE binding_id IS NOT NULL;
