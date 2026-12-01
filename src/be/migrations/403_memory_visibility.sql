-- Existing memories are unclassified. The API only shares them after explicit classification.
ALTER TABLE agent_memory ADD COLUMN visibility TEXT;
CREATE INDEX idx_agent_memory_visibility ON agent_memory (visibility);
DROP INDEX idx_agent_memory_key;
CREATE UNIQUE INDEX idx_agent_memory_key
ON agent_memory (scope, COALESCE("agentId", ''), key, "chunkIndex", COALESCE(visibility, ''))
WHERE key IS NOT NULL;
