-- Preserve permission history while admitting installation identities.
CREATE TABLE permission_audit_new (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  ts TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  principalType TEXT NOT NULL CHECK (principalType IN ('agent','user','operator','guest','extension')),
  principalId TEXT,
  originatorUserId TEXT,
  verb TEXT NOT NULL,
  resourceType TEXT,
  resourceId TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('allow','deny')),
  reason TEXT,
  source TEXT NOT NULL CHECK (source IN ('mcp','http')),
  extensionVersion INTEGER,
  sourceStepId TEXT,
  sourceScriptRunId TEXT
);
INSERT INTO permission_audit_new (id, ts, principalType, principalId, originatorUserId, verb, resourceType, resourceId, decision, reason, source)
SELECT id, ts, principalType, principalId, originatorUserId, verb, resourceType, resourceId, decision, reason, source FROM permission_audit;
DROP TABLE permission_audit;
ALTER TABLE permission_audit_new RENAME TO permission_audit;
CREATE INDEX idx_permission_audit_ts ON permission_audit(ts);
CREATE INDEX idx_permission_audit_decision_ts ON permission_audit(decision, ts);
CREATE INDEX idx_permission_audit_principal_ts ON permission_audit(principalId, ts);

-- Evidence survives uninstall and candidate retries. Conversion and ownership changes commit together.
CREATE TABLE extension_identity_retirements (
  id TEXT PRIMARY KEY,
  extensionId TEXT,
  extensionName TEXT NOT NULL,
  agentSnapshot TEXT NOT NULL,
  defaultLinks TEXT NOT NULL DEFAULT '[]',
  convertedAt TEXT,
  createdAt TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT
);

-- Durable origin for events that can be delivered after restart or uninstall.
CREATE TABLE extension_origins (
  kind TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "extensionId" TEXT NOT NULL,
  version INTEGER NOT NULL,
  "createdAt" TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  PRIMARY KEY (kind, "entityId")
);

-- Pin supported operations to the immutable content selected by activation.
CREATE TABLE extension_permissions (
  "extensionId" TEXT NOT NULL,
  version INTEGER NOT NULL,
  operation TEXT NOT NULL,
  "contentHash" TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  PRIMARY KEY ("extensionId", version, operation)
);
