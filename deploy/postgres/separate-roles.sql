-- Optional hardening (docs/SECURITY.md §7, docs/deploy/pilot-free-cloud.md §7): run the backend with a
-- database role that cannot undo the audit logs.
--
-- The audit tables (command_audit, access_audit, organization_audit, kid_sync_audit) refuse UPDATE, DELETE
-- and TRUNCATE by trigger. A role that owns the tables can still drop or disable those triggers, so with
-- one role for everything the backend's own credentials could rewrite history. This script splits it:
--   * the owner role (the one that runs this script and `db:migrate`) owns the schema and every table;
--   * the app role (the backend's DATABASE_URL) may read and write the ordinary tables, but on the audit
--     tables only INSERT and SELECT, and it cannot create, alter or drop anything.
--
-- Before: create the app role yourself (its password never goes into this repository), e.g. in psql or the
-- Supabase SQL editor, as the owner:   CREATE ROLE obda_app LOGIN PASSWORD '<long random password>';
-- Run:     psql "$OWNER_DATABASE_URL" -v app_role=obda_app -f deploy/postgres/separate-roles.sql
-- Then:    set the backend's DATABASE_URL to the app role, DB_MIGRATE_ON_START=0, and run migrations with
--          the owner's URL (`DATABASE_URL=$OWNER_DATABASE_URL pnpm --filter @obda/backend db:migrate`).
--          Run this script again after every migration (new tables get the app's rights from here).
-- Single-role setups keep working without it; nothing in the backend depends on it.

\set ON_ERROR_STOP on

BEGIN;

-- Nothing new in the schema from the app role (or from any other role by default).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM :"app_role";
GRANT USAGE ON SCHEMA public TO :"app_role";

-- Ordinary tables: read and write rows (no TRUNCATE, REFERENCES or TRIGGER).
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_role";

-- Audit logs: append and read only.
REVOKE UPDATE, DELETE ON command_audit, access_audit, organization_audit, kid_sync_audit FROM :"app_role";

-- The migration record belongs to the owner; the app may only read it.
REVOKE INSERT, UPDATE, DELETE ON obda_schema_migrations FROM :"app_role";

COMMIT;
