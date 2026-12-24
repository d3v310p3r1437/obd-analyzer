ALTER TABLE sessions ADD COLUMN IF NOT EXISTS client_kind text NOT NULL DEFAULT 'app'
  CHECK (client_kind IN ('app', 'web'));

CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS sessions_revoked ON sessions (revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS share_links_expires ON share_links (expires_at);

DELETE FROM step_up_challenges WHERE purpose !~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:invite|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$';
ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:invite|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$');
