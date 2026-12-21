-- Swarm Apps as an extension asset kind (extensions stack).
--
-- An extension can ship apps (`assets.apps`). Each installed app gets an `extension_assets`
-- row of kind 'app', like the other kinds. The app itself stays in `apps`, and its rows stay
-- in the KV store: nothing else changes.
--
-- Allow the 'app' asset kind. SQLite cannot change a CHECK in place, so rebuild the table with
-- the 465 shape plus the 'app' kind. Every row is copied unchanged.
CREATE TABLE extension_assets_new (
  id TEXT PRIMARY KEY,
  extensionId TEXT NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('script', 'schedule', 'workflow', 'skill', 'agent-profile', 'app')),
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
