-- No-op on SQLite (decision D12: one file per engine with the same ordinal).
-- The Postgres file of this ordinal indexes the channel @mention lookup;
-- SQLite keeps its LIKE match on the JSON text.
SELECT 1;
