-- Ontology loop guard: the chain of workflows and actions a run or task descends from
-- (JSON array of `workflow:<id>` / `action:<appId>/<name>`). Server-set only, never from
-- trigger data or task input. NULL outside ontology chains.
ALTER TABLE "workflow_runs" ADD COLUMN "originChain" text;
ALTER TABLE "agent_tasks" ADD COLUMN "originChain" text;
