-- No-op on SQLite (decision D12: one file per engine with the same ordinal).
-- The Postgres file of this ordinal adds partial and covering indexes from the
-- Postgres 18 query audit; SQLite plans these queries differently.
SELECT 1;
