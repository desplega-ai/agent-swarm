// Env var names for DB retention policies. Kept in a zero-dependency module so
// src/tests/preload.ts can disable retention for spawned servers without loading
// src/be/db-retention.ts and its transitive storage/otel graph on every test file.
export const DB_RETENTION_ENV_KEYS = [
  "SESSION_LOG_RETENTION_DAYS",
  "AGENT_LOG_RETENTION_DAYS",
  "EVENTS_RETENTION_DAYS",
  "CONTEXT_VERSIONS_KEEP_LATEST",
  "SCRIPT_RUNS_RETENTION_DAYS",
  "WORKFLOW_RUNS_RETENTION_DAYS",
  "SESSION_TOKENS_RETENTION_DAYS",
  "OBJECT_EVENTS_RETENTION_DAYS",
] as const;
