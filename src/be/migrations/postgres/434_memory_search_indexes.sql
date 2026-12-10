-- migrate:no-transaction
-- Memory search filter indexes from the Postgres 18 query audit, built
-- CONCURRENTLY (see 433). The vector index is not here: memory_vec has no
-- fixed dimension, so the store builds one per EMBEDDING_DIMENSIONS at run time.
-- The SQLite file of this ordinal is a no-op.

-- The search filter columns of agent_memory, read from the index alone.
DROP INDEX CONCURRENTLY IF EXISTS "idx_agent_memory_search_cover";
CREATE INDEX CONCURRENTLY "idx_agent_memory_search_cover"
  ON "agent_memory" (id) INCLUDE ("agentId", scope, "expiresAt", source, "sourceTaskId");

-- The review-task exclusion: is this source task a review? The predicate
-- repeats the review rule of src/be/memory/review-recall-filter.ts (taskType
-- review, tags re-review and pr-review-demo); a changed rule still filters
-- right, it only stops using this index.
DROP INDEX CONCURRENTLY IF EXISTS "idx_agent_tasks_review_ids";
CREATE INDEX CONCURRENTLY "idx_agent_tasks_review_ids"
  ON "agent_tasks" (id)
  WHERE "taskType" = 'review' OR tags @> '["re-review"]'::jsonb OR tags @> '["pr-review-demo"]'::jsonb;
