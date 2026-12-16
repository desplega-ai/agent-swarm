-- Durable recovery fork proofs survive extension or asset deletion.
-- Multiple immutable copies may exist for one reviewed revision.
CREATE TABLE extension_recovery_copies (
  "reviewRevision" TEXT NOT NULL,
  kind TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "copyId" TEXT NOT NULL,
  "copyHash" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT,
  PRIMARY KEY ("reviewRevision", "copyId")
);

-- Atomic restore decision audit. One immutable decision per reviewed revision.
-- No foreign keys to mutable entities so audit records survive deletion or uninstall.
CREATE TABLE extension_asset_restores (
  "reviewRevision" TEXT PRIMARY KEY NOT NULL,
  "extensionId" TEXT NOT NULL,
  kind TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  version INTEGER NOT NULL,
  "recoveryCopyId" TEXT NOT NULL,
  "actorKind" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "approverId" TEXT,
  "approvalRequestId" TEXT,
  "createdAt" TEXT NOT NULL,
  created_by TEXT,
  updated_by TEXT
);
