-- Background user deletion (DELETE /api/users/{id}).
-- Matches SQLite migration 425_user_delete_jobs.sql.

ALTER TABLE "user_merge_jobs" ALTER COLUMN "targetUserId" DROP NOT NULL;
ALTER TABLE "users" ADD COLUMN "deletingAt" text;
