-- Profiles are inert templates. Worker provenance survives profile removal.
CREATE TABLE agent_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT
);
ALTER TABLE agents ADD COLUMN sourceAgentProfileId TEXT;
ALTER TABLE agents ADD COLUMN sourceAgentProfileRevision INTEGER;

-- Preserve the complete provenance and pause state of existing asset rows.
CREATE TABLE extension_assets_new (
  id TEXT PRIMARY KEY,
  extensionId TEXT NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('script', 'schedule', 'workflow', 'skill', 'agent-profile')),
  assetId TEXT NOT NULL,
  name TEXT NOT NULL,
  seededHash TEXT NOT NULL,
  enabledBefore INTEGER,
  created_by TEXT,
  updated_by TEXT,
  createdAt TEXT NOT NULL DEFAULT (datetime('now')),
  updatedAt TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(extensionId, kind, name)
);
INSERT INTO extension_assets_new (id, extensionId, kind, assetId, name, seededHash, enabledBefore, created_by, updated_by, createdAt, updatedAt)
SELECT id, extensionId, kind, assetId, name, seededHash, enabledBefore, created_by, updated_by, createdAt, updatedAt FROM extension_assets;
DROP TABLE extension_assets;
ALTER TABLE extension_assets_new RENAME TO extension_assets;
CREATE INDEX idx_extension_assets_kind_asset ON extension_assets(kind, assetId);
