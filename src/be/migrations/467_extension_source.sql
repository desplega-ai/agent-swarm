-- Provenance of each extension installation (extensions stack, step 9).
-- 'legacy': installed before this migration, with no proven source. Every existing row
-- keeps 'legacy' from the column default.
-- 'catalog': installed from the image's predefined extension catalog.
-- 'inline': installed from an inline bundle (manifest + files).
-- 'builtin': installed at boot by the trusted built-in installer only.
-- 'registry': reserved for a planned remote package registry (unused; read-safe on rollback).
-- No CHECK constraint: valid values live in EXTENSION_SOURCES
-- (packages/storage/src/repositories/extensions.ts) and ExtensionSourceSchema (src/types.ts).
ALTER TABLE extensions ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy';
