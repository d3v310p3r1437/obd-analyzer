CREATE TABLE IF NOT EXISTS rate_limits (
  key_hash text COLLATE "C" PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  window_end timestamptz NOT NULL,
  hits integer NOT NULL CHECK (hits >= 1)
);

CREATE INDEX IF NOT EXISTS rate_limits_window_end ON rate_limits (window_end);
