-- Per-task secret injection (issue #3943): the env var name to config key map
-- of a task, as JSON. References only: the values live in swarm_config and the
-- assigned worker fetches them when the task starts. NULL for every task that
-- binds no secret.
ALTER TABLE "agent_tasks" ADD COLUMN "secretEnv" jsonb;
