-- migrate:no-transaction
-- Indexes from the Postgres 18 query audit. Each is partial or covering so it
-- stays small on agent_tasks, which already carries many indexes. They build
-- CONCURRENTLY: writes keep flowing during the build. A failed build leaves an
-- INVALID index, so each build drops its index first and a rerun is safe.
-- The SQLite file of this ordinal is a no-op.

-- GET /cancelled-tasks: one agent's recent cancellations, read from the index alone.
DROP INDEX CONCURRENTLY IF EXISTS "idx_agent_tasks_cancelled_agent_finished";
CREATE INDEX CONCURRENTLY "idx_agent_tasks_cancelled_agent_finished"
  ON "agent_tasks" ("agentId", "finishedAt" DESC) INCLUDE (id) WHERE status = 'cancelled';

-- countActiveTasks: each arm of its OR reads a tiny partial index.
DROP INDEX CONCURRENTLY IF EXISTS "idx_agent_tasks_in_progress_agent";
CREATE INDEX CONCURRENTLY "idx_agent_tasks_in_progress_agent"
  ON "agent_tasks" ("agentId") WHERE status = 'in_progress';
DROP INDEX CONCURRENTLY IF EXISTS "idx_agent_tasks_reviewing_offered";
CREATE INDEX CONCURRENTLY "idx_agent_tasks_reviewing_offered"
  ON "agent_tasks" ("offeredTo") WHERE status = 'reviewing';

-- listAttributionRoots: the roots, the tasks whose output links a PR or MR, and
-- the shipped attachments. The predicates match the query text (github.com).
DROP INDEX CONCURRENTLY IF EXISTS "idx_agent_tasks_attribution_roots";
CREATE INDEX CONCURRENTLY "idx_agent_tasks_attribution_roots"
  ON "agent_tasks" ("createdAt", "requestedByUserId", status, id)
  WHERE "parentTaskId" IS NULL AND "requestedByUserId" IS NOT NULL AND "isHumanFree" = false;
DROP INDEX CONCURRENTLY IF EXISTS "idx_agent_tasks_output_pr_link_gh";
CREATE INDEX CONCURRENTLY "idx_agent_tasks_output_pr_link_gh"
  ON "agent_tasks" (id)
  WHERE output ILIKE '%github.com/%/pull/%' ESCAPE '' OR output ILIKE '%/-/merge_requests/%' ESCAPE '';
DROP INDEX CONCURRENTLY IF EXISTS "idx_task_attachments_shipped_gh";
CREATE INDEX CONCURRENTLY "idx_task_attachments_shipped_gh"
  ON "task_attachments" (task_id)
  WHERE kind = 'page'
     OR (kind = 'url' AND (url ILIKE '%github.com/%/pull/%' ESCAPE '' OR url ILIKE '%/-/merge_requests/%' ESCAPE ''));

-- Cost summaries grouped by UTC day.
DROP INDEX CONCURRENTLY IF EXISTS "idx_session_costs_utc_day_cover";
CREATE INDEX CONCURRENTLY "idx_session_costs_utc_day_cover"
  ON "session_costs" ("createdAt", (("createdAt" AT TIME ZONE 'UTC')::date))
  INCLUDE ("taskId", "agentId", "totalCostUsd", "inputTokens", "outputTokens", "cacheReadTokens",
           "cacheWriteTokens", "durationMs", "credentialKeyType", "credentialKeySuffix");

-- GET /api/sessions scoped to one user, and its inbox read state. INCLUDE
-- holds only ids, enums, numbers and timestamps: a B-tree entry is capped at
-- 2,704 bytes, and a free-text column there (key) can fail a write.
DROP INDEX CONCURRENTLY IF EXISTS "idx_session_summaries_user_cover";
CREATE INDEX CONCURRENTLY "idx_session_summaries_user_cover"
  ON "session_summaries" ("requestedByUserId", "lastActivityAt" DESC)
  INCLUDE ("rootId", "latestStatus", "pendingApprovalCount", "openTaskCount", "lastHumanAt")
  WHERE "requestedByUserId" IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS "idx_inbox_item_state_user_type_item";
CREATE INDEX CONCURRENTLY "idx_inbox_item_state_user_type_item"
  ON "inbox_item_state" ("userId", "itemType", "itemId")
  INCLUDE (status, "snoozeUntil", "lastReadAt", "lastUpdatedAt");

-- Session token auth: unrevoked tokens only (most rows are revoked). No
-- INCLUDE: "objectChain" is unbounded (a depth-12 chain of 256-character ids
-- is about 3.7 KB, over the 2,704-byte B-tree entry cap), and it would fail
-- the build and every later token write. The lookup reads the heap row.
DROP INDEX CONCURRENTLY IF EXISTS "idx_session_tokens_active_hash";
CREATE INDEX CONCURRENTLY "idx_session_tokens_active_hash"
  ON "session_tokens" ("tokenHash")
  WHERE "revokedAt" IS NULL;
