-- Background user deletion (DELETE /api/users/{id}).
-- Matches SQLite migration 425_user_delete_jobs.sql.

ALTER TABLE "user_merge_jobs" ALTER COLUMN "targetUserId" DROP NOT NULL;
ALTER TABLE "users" ADD COLUMN "deletingAt" text;
ALTER TABLE "agent_tasks" ADD COLUMN "ownerDeleted" bigint NOT NULL DEFAULT 0;
ALTER TABLE "session_summaries" ADD COLUMN "ownerDeleted" bigint NOT NULL DEFAULT 0;

DROP INDEX IF EXISTS "idx_agent_tasks_session_owner";
CREATE INDEX "idx_agent_tasks_session_owner"
  ON "agent_tasks" ("scheduleId", "parentTaskId", "requestedByUserId", "ownerDeleted", "id");
