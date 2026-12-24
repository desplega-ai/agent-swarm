-- Installable agent profiles (extensions stack, step 7).
--
-- A profile is a reusable starting point for a new worker: defaults and inert file text,
-- stored as JSON in `payload` (AgentProfilePayloadSchema in packages/extensions). It has no
-- runtime identity. An extension installs it like its other assets (`extension_assets` row,
-- kind 'agent-profile'). `revision` grows by one only when the content changes.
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

-- A worker created from a profile keeps the profile ID and revision it copied. No foreign
-- key: the worker and this record stay when the profile goes.
ALTER TABLE agents ADD COLUMN sourceAgentProfileId TEXT;
ALTER TABLE agents ADD COLUMN sourceAgentProfileRevision INTEGER;

-- Allow the 'agent-profile' asset kind. SQLite cannot change a CHECK in place, so rebuild
-- the table with the 159 shape, the 'agent-profile' kind and the `state` column of 461.
-- Every row is copied unchanged.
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
  state TEXT NOT NULL DEFAULT 'managed',
  UNIQUE(extensionId, kind, name)
);

INSERT INTO extension_assets_new (
  id, extensionId, kind, assetId, name, seededHash, enabledBefore,
  created_by, updated_by, createdAt, updatedAt, state
)
SELECT
  id, extensionId, kind, assetId, name, seededHash, enabledBefore,
  created_by, updated_by, createdAt, updatedAt, state
FROM extension_assets;

DROP TABLE extension_assets;
ALTER TABLE extension_assets_new RENAME TO extension_assets;

CREATE INDEX idx_extension_assets_kind_asset ON extension_assets(kind, assetId);
