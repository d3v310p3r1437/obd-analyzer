CREATE TABLE IF NOT EXISTS access_invites (
  id uuid PRIMARY KEY,
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash text COLLATE "C" NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  role text NOT NULL CHECK (role IN ('driver', 'viewer', 'guest')),
  engine_allowed boolean NOT NULL,
  label text CHECK (char_length(label) BETWEEN 1 AND 40),
  grant_ttl_ms bigint CHECK (grant_ttl_ms > 0),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users (id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  CHECK (engine_allowed = false OR role = 'driver'),
  CHECK (role <> 'guest' OR grant_ttl_ms IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS access_invites_binding ON access_invites (device_id, binding_id, created_at DESC);

CREATE TABLE IF NOT EXISTS access_grants (
  id uuid PRIMARY KEY,
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  grantee_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('driver', 'viewer', 'guest')),
  engine_allowed boolean NOT NULL,
  label text CHECK (char_length(label) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('revoked', 'left', 'expired', 'owner_changed', 'account_deleted')),
  invite_id uuid NOT NULL,
  CHECK (num_nulls(ended_at, end_reason) IN (0, 2)),
  CHECK (engine_allowed = false OR role = 'driver'),
  CHECK (role <> 'guest' OR expires_at IS NOT NULL),
  CHECK (grantee_user_id <> owner_user_id)
);

CREATE INDEX IF NOT EXISTS access_grants_binding ON access_grants (device_id, binding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS access_grants_grantee ON access_grants (grantee_user_id, created_at DESC)
  WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS access_grants_expiry ON access_grants (expires_at)
  WHERE ended_at IS NULL AND expires_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS access_grants_one_open ON access_grants (binding_id, grantee_user_id)
  WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS access_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  event text NOT NULL CHECK (event IN ('invite_created', 'invite_cancelled', 'invite_accepted', 'grant_revoked',
    'grant_left', 'grant_expired', 'grant_ended')),
  actor_user_id uuid,
  session_id uuid,
  device_id text COLLATE "C" NOT NULL,
  binding_id uuid NOT NULL,
  invite_id uuid,
  grant_id uuid,
  grantee_user_id uuid,
  role text NOT NULL CHECK (role IN ('driver', 'viewer', 'guest')),
  engine_allowed boolean NOT NULL,
  expires_at timestamptz,
  reason text
);

CREATE INDEX IF NOT EXISTS access_audit_device ON access_audit (device_id, seq DESC);

CREATE OR REPLACE FUNCTION access_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'access_audit is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER access_audit_append_only
  BEFORE UPDATE OR DELETE ON access_audit
  FOR EACH ROW EXECUTE FUNCTION access_audit_append_only();

CREATE OR REPLACE TRIGGER access_audit_no_truncate
  BEFORE TRUNCATE ON access_audit
  FOR EACH STATEMENT EXECUTE FUNCTION access_audit_append_only();

ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~ '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|(smskey|share):[A-Za-z0-9_-]{1,64})$');
