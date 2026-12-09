-- Background user deletion (DELETE /api/users/{id}).
--
-- Reuses `user_merge_jobs` with `targetUserId = NULL` so delete jobs share the
-- resumable, event-loop-paced batch runner (`src/be/user-merge-jobs.ts`) rather
-- than running synchronous `deleteUser()` inside an HTTP request.
--
-- `users.deletingAt` marks a user whose delete job is draining: the user
-- immediately disappears from active directory/lookup queries and cannot log in
-- or be modified while background batches clear retained references and remove
-- the row.

CREATE TABLE user_merge_jobs_new (
  id TEXT PRIMARY KEY,
  sourceUserId TEXT NOT NULL,
  targetUserId TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  phase TEXT,
  progress TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  nextAttemptAt TEXT,
  createdAt TEXT NOT NULL,
  startedAt TEXT,
  finishedAt TEXT,
  created_by TEXT REFERENCES users(id),
  updated_by TEXT REFERENCES users(id)
);

INSERT INTO user_merge_jobs_new (
  id, sourceUserId, targetUserId, status, phase, progress, error,
  attempts, nextAttemptAt, createdAt, startedAt, finishedAt, created_by, updated_by
)
SELECT
  id, sourceUserId, targetUserId, status, phase, progress, error,
  attempts, nextAttemptAt, createdAt, startedAt, finishedAt, created_by, updated_by
FROM user_merge_jobs;

DROP TABLE user_merge_jobs;
ALTER TABLE user_merge_jobs_new RENAME TO user_merge_jobs;

CREATE INDEX IF NOT EXISTS idx_user_merge_jobs_status ON user_merge_jobs(status);
CREATE INDEX IF NOT EXISTS idx_user_merge_jobs_created_by ON user_merge_jobs(created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_user_merge_jobs_updated_by ON user_merge_jobs(updated_by) WHERE updated_by IS NOT NULL;

ALTER TABLE users ADD COLUMN deletingAt TEXT;
ALTER TABLE agent_tasks ADD COLUMN ownerDeleted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_summaries ADD COLUMN ownerDeleted INTEGER NOT NULL DEFAULT 0;

-- Keep idx_agent_tasks_session_owner covering for readableSessionSql (which checks ownerDeleted).
DROP INDEX IF EXISTS idx_agent_tasks_session_owner;
CREATE INDEX idx_agent_tasks_session_owner
  ON agent_tasks(scheduleId, parentTaskId, requestedByUserId, ownerDeleted, id);
