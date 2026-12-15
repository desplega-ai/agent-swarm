-- Retain the creating agent for audit without tying a profile to that agent's lifetime.
ALTER TABLE agent_profiles ADD COLUMN "createdByAgentId" TEXT;

-- Fork callers and target IDs survive package removal. Targets have no foreign key.
CREATE TABLE asset_forks (
  kind TEXT NOT NULL CHECK(kind IN ('schedule', 'workflow')),
  "assetId" TEXT NOT NULL,
  "agentId" TEXT,
  "userId" TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  diagnostic TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  PRIMARY KEY (kind, "assetId"),
  CHECK (("agentId" IS NOT NULL AND "userId" IS NULL) OR ("agentId" IS NULL AND "userId" IS NOT NULL))
);
CREATE TABLE asset_fork_dependencies (
  kind TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  reference TEXT NOT NULL,
  selector TEXT NOT NULL,
  "targetKind" TEXT NOT NULL CHECK("targetKind" IN ('script', 'workflow')),
  "targetId" TEXT NOT NULL,
  "targetName" TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('global', 'agent', 'swarm')),
  "scopeId" TEXT,
  "extensionId" TEXT NOT NULL,
  "extensionName" TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  PRIMARY KEY (kind, "assetId", reference),
  FOREIGN KEY (kind, "assetId") REFERENCES asset_forks(kind, "assetId") ON DELETE CASCADE
);
CREATE INDEX idx_asset_fork_dependencies_target ON asset_fork_dependencies("targetKind", "targetId");
