-- The workflow run whose swarm-script step this run is. Set only on the thin
-- row the workflow executor writes per step (its step is "sourceStepId"), so
-- NULL means a direct run (script-run, launch-script-run, schedule, nested).
ALTER TABLE script_runs ADD COLUMN "workflowRunId" text;
