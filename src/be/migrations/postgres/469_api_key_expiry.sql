-- When the provider stops accepting a key minted by a browser sign-in.
-- Matches SQLite migration 469_api_key_expiry.sql.
-- Nullable column with no default: catalog-only change, no table rewrite.
ALTER TABLE "api_key_status" ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz(3);
