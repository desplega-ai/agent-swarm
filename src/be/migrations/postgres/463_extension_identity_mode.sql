-- migrate:no-transaction
-- How an extension installation acts at run time (extensions stack, step 6a).
-- 'legacy': through its ext:<name> agent, as before this migration. Every existing row
-- gets it from the column default and keeps running exactly as before.
-- 'principal': as the extension itself, with the runtime grants of its active version.
-- New installs write it (packages/storage/src/repositories/extensions.ts). No CHECK
-- constraint: valid values live in EXTENSION_IDENTITY_MODES (same file).
-- A constant default changes only the catalog: no table rewrite.
ALTER TABLE "extensions" ADD COLUMN IF NOT EXISTS "identityMode" text NOT NULL DEFAULT 'legacy';

-- The same marker on each stored version: the mode of the installation that runs it.
-- 'legacy' for a version stored before this migration, or stored by a legacy installation
-- before a legacy installation could move to principal mode. 'principal' for every version
-- stored from now on. Activating a 'principal' version moves a legacy installation to
-- principal mode. A rollback to a 'legacy' version keeps a legacy installation legacy
-- (packages/storage/src/repositories/extensions.ts).
ALTER TABLE "extension_versions" ADD COLUMN IF NOT EXISTS "identityMode" text NOT NULL DEFAULT 'legacy';

-- An extension principal is an RBAC principal, so its decisions are audited.
-- Each statement commits on its own (no-transaction file), so no lock is held across the
-- table scan: the new CHECK is added NOT VALID (no scan, brief lock), the old one dropped,
-- and VALIDATE scans the table under a lock that lets reads and inserts continue.
-- A rerun after a failure part way starts again from the first statement.
ALTER TABLE "permission_audit" DROP CONSTRAINT IF EXISTS "permission_audit_check_1_next";
ALTER TABLE "permission_audit" ADD CONSTRAINT "permission_audit_check_1_next"
  CHECK ("principalType" IN ('agent', 'user', 'operator', 'guest', 'extension')) NOT VALID;
ALTER TABLE "permission_audit" DROP CONSTRAINT IF EXISTS "permission_audit_check_1";
ALTER TABLE "permission_audit" VALIDATE CONSTRAINT "permission_audit_check_1_next";
ALTER TABLE "permission_audit" RENAME CONSTRAINT "permission_audit_check_1_next" TO "permission_audit_check_1";
