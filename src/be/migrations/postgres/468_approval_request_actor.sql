-- Actor provenance for approval requests created by a principal-mode extension.
-- Matches SQLite migration 468_approval_request_actor.sql.
-- Nullable column with no default: catalog-only change, no table rewrite.
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "createdByAgentId" text;
