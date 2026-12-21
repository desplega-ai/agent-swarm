-- migrate:no-transaction
-- Swarm Apps as an extension asset kind (extensions stack).
-- Matches SQLite migration 466_extension_apps.sql.
-- Each statement commits on its own (no-transaction file). A rerun after a failure part way
-- starts again from the first statement, so every statement can run twice.

-- Allow the 'app' asset kind. The new CHECK is added NOT VALID (no scan, brief lock), the old
-- one dropped, and VALIDATE scans the table under a lock that lets reads and writes continue.
-- Every row stays as it is.
ALTER TABLE "extension_assets" DROP CONSTRAINT IF EXISTS "extension_assets_check_1_next";
ALTER TABLE "extension_assets" ADD CONSTRAINT "extension_assets_check_1_next"
  CHECK ("kind" IN ('script', 'schedule', 'workflow', 'skill', 'agent-profile', 'app')) NOT VALID;
ALTER TABLE "extension_assets" DROP CONSTRAINT IF EXISTS "extension_assets_check_1";
ALTER TABLE "extension_assets" VALIDATE CONSTRAINT "extension_assets_check_1_next";
ALTER TABLE "extension_assets" RENAME CONSTRAINT "extension_assets_check_1_next" TO "extension_assets_check_1";
