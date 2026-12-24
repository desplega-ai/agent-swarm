-- Administrator runtime grants for one installed extension version.
--
-- A row lets the active version of an extension, with exactly this content hash, use one
-- runtime operation (`db-query`, `kv-namespace:ext:<namespace>`, ...). The list of
-- grantable operations is in packages/extensions/src/runtime-operations.ts.
--
-- No runtime check reads these rows yet: extensions still act through their `ext:` agent.
-- The extension principal reads them when it replaces that agent.
--
-- A grant never outlives its version. The repository deletes the grants of every other
-- version when the active version changes (upgrade or rollback), so an old grant never
-- comes back. Uninstall deletes them through the foreign key.
CREATE TABLE extension_permissions (
  extensionId TEXT NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  operation TEXT NOT NULL,
  contentHash TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  createdAt TEXT NOT NULL,
  PRIMARY KEY (extensionId, version, operation)
);
