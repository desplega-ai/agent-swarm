-- Caller-supplied, harness-agnostic task metadata (JSON object).
ALTER TABLE "agent_tasks" ADD COLUMN "metadata" jsonb;
