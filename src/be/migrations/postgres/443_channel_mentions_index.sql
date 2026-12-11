-- migrate:no-transaction
-- The channel @mention lookup (GET /me, /api/poll) seq-scanned channel_messages
-- with ILIKE on the JSON text. This GIN index serves the repository's
-- containment match on the lowercased array: mentions match in any letter
-- case, like the SQLite LIKE. Built CONCURRENTLY (see 434). The SQLite file of
-- this ordinal is a no-op.
DROP INDEX CONCURRENTLY IF EXISTS "idx_channel_messages_mentions_ci";
CREATE INDEX CONCURRENTLY "idx_channel_messages_mentions_ci"
  ON "channel_messages" USING gin ((lower(mentions::text)::jsonb) jsonb_path_ops);
