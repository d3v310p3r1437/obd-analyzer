ALTER TABLE access_invites ADD COLUMN IF NOT EXISTS location_allowed boolean;
UPDATE access_invites SET location_allowed = (role = 'driver') WHERE location_allowed IS NULL;
ALTER TABLE access_invites ALTER COLUMN location_allowed SET NOT NULL;

ALTER TABLE access_grants ADD COLUMN IF NOT EXISTS location_allowed boolean;
UPDATE access_grants SET location_allowed = (role = 'driver') WHERE location_allowed IS NULL;
ALTER TABLE access_grants ALTER COLUMN location_allowed SET NOT NULL;

ALTER TABLE access_grants ADD COLUMN IF NOT EXISTS approved_at timestamptz;
UPDATE access_grants SET approved_at = created_at WHERE approved_at IS NULL;
ALTER TABLE access_grants DROP CONSTRAINT IF EXISTS access_grants_approval_check;
ALTER TABLE access_grants ADD CONSTRAINT access_grants_approval_check
  CHECK (approved_at IS NOT NULL OR engine_allowed);

ALTER TABLE access_audit DROP CONSTRAINT IF EXISTS access_audit_event_check;
ALTER TABLE access_audit ADD CONSTRAINT access_audit_event_check
  CHECK (event IN ('invite_created', 'invite_cancelled', 'invite_accepted', 'grant_revoked', 'grant_left',
    'grant_expired', 'grant_ended', 'grant_approved', 'grant_location_changed'));

ALTER TABLE organization_audit DROP CONSTRAINT IF EXISTS organization_audit_event_check;
ALTER TABLE organization_audit ADD CONSTRAINT organization_audit_event_check CHECK (event IN (
  'org_created', 'org_closed', 'member_invited', 'member_invite_cancelled', 'member_joined',
  'member_updated', 'member_removed', 'member_left', 'member_ended', 'group_created', 'group_deleted',
  'device_added', 'device_moved', 'device_removed', 'device_ended', 'engine_changed',
  'service_token_created', 'service_token_cancelled', 'service_started', 'service_ended',
  'service_expired', 'ownership_transferred'));

DELETE FROM step_up_challenges WHERE purpose !~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64}|approve:[A-Za-z0-9_-]{1,64}|locate:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:(invite|transfer)|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$';
ALTER TABLE step_up_challenges DROP CONSTRAINT IF EXISTS step_up_challenges_purpose_check;
ALTER TABLE step_up_challenges ADD CONSTRAINT step_up_challenges_purpose_check
  CHECK (purpose ~
  '^(cmd:[A-Za-z0-9_-]{1,64}:[A-Z_]{1,32}|smskey:[A-Za-z0-9_-]{1,64}|smskey-revoke:[A-Za-z0-9_-]{1,64}|share:[A-Za-z0-9_-]{1,64}:(invite|workshop|engine:[A-Za-z0-9_-]{1,64}|org:[A-Za-z0-9_-]{1,64}|approve:[A-Za-z0-9_-]{1,64}|locate:[A-Za-z0-9_-]{1,64})|org:[A-Za-z0-9_-]{1,64}:(invite|transfer)|account:(delete|export|logout_all)|device:unbind:[A-Za-z0-9_-]{1,64})$');
