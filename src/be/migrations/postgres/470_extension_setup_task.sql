-- The one-time setup task of an extension that declares `setup.task` (manifest). NULL until
-- the server creates it, so one installation gets one task: enable claims it with a
-- compare-and-set on this column.
ALTER TABLE "extensions" ADD COLUMN IF NOT EXISTS "setupTaskId" text;
