-- Idempotency-Key records for atomic batch DAG task creation
-- (`POST /api/tasks/batch` and `create-task-plan` MCP tool).
--
-- One row stores all tasks created in a single batch transaction, in original
-- submission order (`entriesJson`: `[{ taskId, key? }]`). It commits in the
-- same transaction as the created tasks, so a retry after a lost response
-- returns the same tasks without creating duplicates.
--
-- Scope is (principal, keyHash): stable caller identity and SHA-256 of the
-- client key. requestFingerprint is a SHA-256 of the canonical batch request;
-- a different payload under the same key fails with conflict (409).

CREATE TABLE IF NOT EXISTS task_batch_idempotency_keys (
  id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  keyHash TEXT NOT NULL,
  requestFingerprint TEXT NOT NULL,
  entriesJson TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_batch_idempotency_keys_scope
  ON task_batch_idempotency_keys(principal, keyHash);
