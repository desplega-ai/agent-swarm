-- The state of the one-time setup script of an extension that declares `setup.script` (manifest),
-- as JSON: status, script run ID, lease and error. NULL until a run starts. A run claims it with
-- a compare-and-set, so two enables or two API processes start one run.
ALTER TABLE "extensions" ADD COLUMN IF NOT EXISTS "setupScript" text;
