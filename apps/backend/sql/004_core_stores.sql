CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  phone_key text COLLATE "C" NOT NULL UNIQUE CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  phone_masked text NOT NULL CHECK (char_length(phone_masked) <= 32 AND phone_masked !~ '[0-9]{5}'),
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS otp_challenges (
  phone_key text COLLATE "C" PRIMARY KEY CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  id uuid NOT NULL,
  code_hash text COLLATE "C" NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS otp_challenges_created ON otp_challenges (created_at);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_name text,
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text,
  CHECK (num_nulls(revoked_at, revoke_reason) IN (0, 2))
);

CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id, created_at, id);

CREATE TABLE IF NOT EXISTS auth_tokens (
  hash text COLLATE "C" PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
  session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE INDEX IF NOT EXISTS auth_tokens_session ON auth_tokens (session_id, kind);
CREATE INDEX IF NOT EXISTS auth_tokens_user ON auth_tokens (user_id);

CREATE TABLE IF NOT EXISTS user_records (
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('vehicle', 'report', 'serviceNote')),
  id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  seq bigint NOT NULL CHECK (seq >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL,
  data json,
  PRIMARY KEY (user_id, kind, id),
  CHECK (deleted = (data IS NULL))
);

CREATE INDEX IF NOT EXISTS user_records_seq ON user_records (user_id, seq);
CREATE INDEX IF NOT EXISTS user_records_live ON user_records (user_id, kind, seq) WHERE NOT deleted;

CREATE TABLE IF NOT EXISTS user_record_seq (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  last_seq bigint NOT NULL CHECK (last_seq >= 1)
);

CREATE TABLE IF NOT EXISTS share_links (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  report_id uuid NOT NULL,
  token_hash text COLLATE "C" NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS share_links_user ON share_links (user_id, report_id, created_at, id);

ALTER TABLE devices
  ADD CONSTRAINT devices_user_fk FOREIGN KEY (user_id) REFERENCES users (id);
