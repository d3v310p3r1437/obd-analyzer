CREATE TABLE IF NOT EXISTS step_up_keys (
  session_id uuid PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key text NOT NULL CHECK (public_key ~ '^[A-Za-z0-9_-]{87}$'),
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS step_up_challenges (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose text NOT NULL
    CHECK (purpose ~ '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64})$'),
  nonce text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{43}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS step_up_challenges_expiry ON step_up_challenges (expires_at);
