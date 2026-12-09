-- Record the schedule that triggered a script run or workflow run so schedule
-- detail views and run list queries can filter by scheduleId directly.
ALTER TABLE "script_runs" ADD COLUMN "scheduleId" text;
CREATE INDEX IF NOT EXISTS "idx_script_runs_schedule_started"
  ON "script_runs" ("scheduleId", "startedAt" DESC)
  WHERE "scheduleId" IS NOT NULL;

ALTER TABLE "workflow_runs" ADD COLUMN "scheduleId" text;
UPDATE "workflow_runs"
  SET "scheduleId" = "triggerData"->>'scheduleId'
  WHERE "triggerType" = 'schedule'
    AND "triggerData" IS NOT NULL
    AND jsonb_typeof("triggerData") = 'object'
    AND jsonb_typeof("triggerData"->'scheduleId') = 'string'
    AND length("triggerData"->>'scheduleId') > 0;
CREATE INDEX IF NOT EXISTS "idx_workflow_runs_workflow_schedule_started"
  ON "workflow_runs" ("workflowId", "scheduleId", "startedAt" DESC, "id" DESC)
  WHERE "scheduleId" IS NOT NULL;
