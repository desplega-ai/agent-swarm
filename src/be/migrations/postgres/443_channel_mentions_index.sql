-- migrate:no-transaction
-- The channel @mention lookup (GET /me, /api/poll) seq-scanned channel_messages
-- with ILIKE on the JSON text. This GIN index serves the repository's
-- containment match on the lowercased array, with each element cut after its
-- last escaped quote: the old ILIKE matched `"<id>"` from there too. Built
-- CONCURRENTLY (see 434). The SQLite file of this ordinal is a no-op.
DROP INDEX CONCURRENTLY IF EXISTS "idx_channel_messages_mentions_ci";
CREATE INDEX CONCURRENTLY "idx_channel_messages_mentions_ci"
  ON "channel_messages" USING gin (
    (lower(regexp_replace(mentions::text, '"(?:[^"\\]|\\.)*\\"', '"', 'g'))::jsonb) jsonb_path_ops
  );
