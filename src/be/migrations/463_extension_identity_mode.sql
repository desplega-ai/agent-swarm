-- How an extension installation acts at run time (extensions stack, step 6a).
-- 'legacy': through its ext:<name> agent, as before this migration. Every existing row
-- gets it from the column default and keeps running exactly as before.
-- 'principal': as the extension itself, with the runtime grants of its active version.
-- New installs write it (packages/storage/src/repositories/extensions.ts). No CHECK
-- constraint: valid values live in EXTENSION_IDENTITY_MODES (same file).
ALTER TABLE extensions ADD COLUMN "identityMode" TEXT NOT NULL DEFAULT 'legacy';

-- The same marker on each stored version: the mode of the installation that runs it.
-- 'legacy' for a version stored before this migration, or stored by a legacy installation
-- before a legacy installation could move to principal mode. 'principal' for every version
-- stored from now on. Activating a 'principal' version moves a legacy installation to
-- principal mode. A rollback to a 'legacy' version keeps a legacy installation legacy
-- (packages/storage/src/repositories/extensions.ts).
ALTER TABLE extension_versions ADD COLUMN "identityMode" TEXT NOT NULL DEFAULT 'legacy';

-- An extension principal is an RBAC principal, so its decisions are audited.
-- SQLite cannot change a CHECK in place, so rebuild the table with the 198 shape
-- plus the new principal type. Every row is copied unchanged.
CREATE TABLE permission_audit_new (
  id               TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  ts               TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  principalType    TEXT NOT NULL CHECK (principalType IN ('agent','user','operator','guest','extension')),
  principalId      TEXT,
  originatorUserId TEXT,
  verb             TEXT NOT NULL,
  resourceType     TEXT,
  resourceId       TEXT,
  decision         TEXT NOT NULL CHECK (decision IN ('allow','deny')),
  reason           TEXT,
  source           TEXT NOT NULL CHECK (source IN ('mcp','http'))
);

INSERT INTO permission_audit_new (
  id, ts, principalType, principalId, originatorUserId,
  verb, resourceType, resourceId, decision, reason, source
)
SELECT
  id, ts, principalType, principalId, originatorUserId,
  verb, resourceType, resourceId, decision, reason, source
FROM permission_audit;

DROP TABLE permission_audit;
ALTER TABLE permission_audit_new RENAME TO permission_audit;

CREATE INDEX idx_permission_audit_ts ON permission_audit(ts);
CREATE INDEX idx_permission_audit_decision_ts ON permission_audit(decision, ts);
CREATE INDEX idx_permission_audit_principal_ts ON permission_audit(principalId, ts);
