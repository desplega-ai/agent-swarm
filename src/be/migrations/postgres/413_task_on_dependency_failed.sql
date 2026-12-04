-- Per-task policy when a dependency in `dependsOn` fails or is cancelled:
-- 'cascade' (default) cascade-fails this task; 'hold' leaves this task open
-- so reopening and completing the failed dependency can unblock it.
-- NULL means default ('cascade') for rows written before this column existed.
-- No CHECK constraint: valid values live in TaskDependencyFailurePolicySchema
-- (src/types.ts), matching statusKind.
ALTER TABLE agent_tasks ADD COLUMN "onDependencyFailed" text;
ALTER TABLE agent_tasks ADD COLUMN "claimEpoch" bigint NOT NULL DEFAULT 0;
ALTER TABLE agent_tasks ADD COLUMN "reopenCount" bigint NOT NULL DEFAULT 0;
ALTER TABLE slack_messages ADD COLUMN IF NOT EXISTS rendered_finished_at timestamptz(3);
