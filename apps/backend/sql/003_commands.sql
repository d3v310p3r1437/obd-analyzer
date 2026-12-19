CREATE TABLE IF NOT EXISTS device_commands (
  id uuid PRIMARY KEY,
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  binding_id uuid NOT NULL,
  user_id uuid NOT NULL,
  command text NOT NULL CHECK (command IN ('STATUS', 'LOCATE', 'LOCK', 'UNLOCK', 'MIRROR_FOLD', 'MIRROR_UNFOLD',
    'ENGINE_START', 'ENGINE_STOP')),
  params jsonb NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'acked', 'succeeded', 'rejected', 'failed', 'expired')),
  reason text,
  result jsonb,
  ctr bigint NOT NULL CHECK (ctr BETWEEN 0 AND 4294967295),
  kid text NOT NULL CHECK (kid ~ '^[0-9a-z]{1,8}$'),
  signer_key_id text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  result_deadline_at timestamptz NOT NULL,
  acked_at timestamptz,
  completed_at timestamptz,
  version integer NOT NULL CHECK (version >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS device_commands_idempotency
  ON device_commands (user_id, device_id, idempotency_key);
CREATE INDEX IF NOT EXISTS device_commands_binding
  ON device_commands (device_id, binding_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS device_commands_open
  ON device_commands (created_at, id) WHERE status IN ('queued', 'sent', 'acked');
CREATE INDEX IF NOT EXISTS device_commands_created ON device_commands (created_at);

CREATE TABLE IF NOT EXISTS device_command_counters (
  device_id text COLLATE "C" PRIMARY KEY CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  last_ctr bigint NOT NULL CHECK (last_ctr BETWEEN 0 AND 4294967295)
);

CREATE TABLE IF NOT EXISTS command_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  event text NOT NULL CHECK (event IN ('denied', 'created', 'sent', 'publish_failed', 'acked', 'completed',
    'expired')),
  user_id uuid NOT NULL,
  session_id uuid,
  device_id text COLLATE "C" NOT NULL,
  command_id uuid,
  command text NOT NULL,
  status text,
  reason text,
  ctr bigint,
  kid text,
  signer_key_id text,
  has_location boolean NOT NULL
);

CREATE INDEX IF NOT EXISTS command_audit_device ON command_audit (device_id, seq DESC);

CREATE OR REPLACE FUNCTION command_audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'command_audit is append-only';
END;
$$;

CREATE OR REPLACE TRIGGER command_audit_append_only
  BEFORE UPDATE OR DELETE ON command_audit
  FOR EACH ROW EXECUTE FUNCTION command_audit_append_only();

CREATE OR REPLACE TRIGGER command_audit_no_truncate
  BEFORE TRUNCATE ON command_audit
  FOR EACH STATEMENT EXECUTE FUNCTION command_audit_append_only();
