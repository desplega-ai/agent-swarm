-- Proof that a worker's final profile sync landed (issue #3656).
-- One row per task whose session ran in a local environment, written when the
-- runner's final sync finished. profileDigest is computed by the API from the
-- profile it holds at that moment, so a later write-back shows up as a digest
-- that no longer matches the agent's current profile.
CREATE TABLE IF NOT EXISTS profile_sync_receipts (
    id TEXT PRIMARY KEY,
    agentId TEXT NOT NULL,
    taskId TEXT,
    runtimeInstanceId TEXT,
    status TEXT NOT NULL CHECK (status IN ('synced', 'failed')),
    error TEXT,
    fieldDigests TEXT,
    profileDigest TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    FOREIGN KEY (agentId) REFERENCES agents(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_profile_sync_receipts_agent ON profile_sync_receipts(agentId, createdAt);
CREATE INDEX IF NOT EXISTS idx_profile_sync_receipts_task ON profile_sync_receipts(taskId);

-- Set when a terminate call failed and the provider could not confirm the
-- runtime is gone; cleared once a stop is confirmed. NULL: no unconfirmed stop.
ALTER TABLE runtime_instances ADD COLUMN terminate_error TEXT;
