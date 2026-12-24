CREATE TABLE IF NOT EXISTS sms_key_state (
  device_id text COLLATE "C" NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  subject text COLLATE "C" NOT NULL CHECK (subject ~ '^[A-Za-z0-9_-]{1,64}$'),
  gen bigint NOT NULL CHECK (gen BETWEEN 0 AND 4294967295),
  ctr_floor bigint NOT NULL CHECK (ctr_floor BETWEEN 0 AND 4294967295),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (device_id, subject)
);

ALTER TABLE kid_sync_audit DROP CONSTRAINT IF EXISTS kid_sync_audit_trigger_check;
ALTER TABLE kid_sync_audit ADD CONSTRAINT kid_sync_audit_trigger_check
  CHECK (trigger IN ('claim', 'unbind', 'account_deleted', 'seen', 'unknown_kid', 'ack', 'share', 'sms_key_issued',
    'sms_key_lost'));

ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~ '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|(smskey|smskey-revoke|share):[A-Za-z0-9_-]{1,64})$');
