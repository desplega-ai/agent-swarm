-- Record the schedule that triggered a script run or workflow run so schedule
-- detail views and run list queries can filter by scheduleId directly.
ALTER TABLE script_runs ADD COLUMN "scheduleId" TEXT;
CREATE INDEX IF NOT EXISTS idx_script_runs_schedule_started
  ON script_runs("scheduleId", "startedAt" DESC)
  WHERE "scheduleId" IS NOT NULL;

ALTER TABLE workflow_runs ADD COLUMN "scheduleId" TEXT;
UPDATE workflow_runs
  SET "scheduleId" = json_extract("triggerData", '$.scheduleId')
  WHERE "triggerType" = 'schedule'
    AND "triggerData" IS NOT NULL
    AND json_valid("triggerData")
    AND json_type("triggerData") = 'object'
    AND json_type("triggerData", '$.scheduleId') = 'text'
    AND length(json_extract("triggerData", '$.scheduleId')) > 0;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow_schedule_started
  ON workflow_runs("workflowId", "scheduleId", "startedAt" DESC, id DESC)
  WHERE "scheduleId" IS NOT NULL;
