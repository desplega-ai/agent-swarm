-- Run credentials of the extension principal (extensions stack, step 6a-B).
--
-- A hook, a scheduled script or a workflow script node of a principal-mode extension calls
-- the API with a short-lived `aseext_` bearer that names one installation and version
-- (src/extensions/principal.ts). A scheduled or workflow script can reach any API replica,
-- so the credential lives here, not in one process. Only the sha256 of the bearer is
-- stored, as for session_tokens.
--
-- A row ends when its run ends, when its expiry passes, or when the installation is
-- disabled, auto-disabled, uninstalled (foreign key) or activates another version (the
-- repository deletes the rows of every other version in the same transaction).
--
-- sourceStepId, sourceScriptRunId and objectChain are the provenance of the run, as on a
-- script run's session token: the rows its calls create point back at the schedule's script
-- run, or at the workflow step and its origin chain.
CREATE TABLE extension_run_credentials (
  id TEXT PRIMARY KEY,
  tokenHash TEXT NOT NULL UNIQUE,
  extensionId TEXT NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  contentHash TEXT NOT NULL,
  sourceStepId TEXT,
  sourceScriptRunId TEXT,
  objectChain TEXT,
  expiresAt TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

CREATE INDEX idx_extension_run_credentials_extension
  ON extension_run_credentials(extensionId, version);
