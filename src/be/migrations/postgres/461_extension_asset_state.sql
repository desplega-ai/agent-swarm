-- Ownership of each extension asset. 'managed': the live asset differs from its
-- package only in operator settings, so a package update may write it. 'replaced':
-- a user edited its package content, so the package never writes or deletes it again.
-- Existing rows start 'managed'. The boot conversion (src/be/extensions/asset-hash-upgrade.ts)
-- classifies them once. No CHECK constraint: valid values live in
-- EXTENSION_ASSET_STATES (packages/storage/src/repositories/extensions.ts).
ALTER TABLE "extension_assets" ADD COLUMN "state" text NOT NULL DEFAULT 'managed';
