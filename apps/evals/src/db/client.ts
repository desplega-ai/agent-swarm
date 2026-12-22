import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Client, createClient } from "@libsql/client";

/**
 * Local embedded-replica file: `EVALS_DB_REPLICA_PATH` (the Docker image sets
 * it to a path on a volume), else `evals/evals-replica.db` regardless of cwd
 * (gitignored). The old `evals/evals.db` is a FROZEN BACKUP of pre-Turso data:
 * new code must never open it, which is why there is no implicit
 * `file:evals.db` default below.
 */
function replicaPath(): string {
  return process.env.EVALS_DB_REPLICA_PATH || join(import.meta.dir, "../../evals-replica.db");
}

/**
 * libsql errors that mean the local replica files are unusable. The client sets
 * no error code on them, so this matches the start of the message. Do not
 * loosen it: a 403 or 5xx from the primary also says "please delete the
 * database", and remote errors can quote any text further on.
 */
const DAMAGED_REPLICA =
  /^(WalConflict$|sync error: (invalid local state|json decode error|failed to verify metadata file|server returned a lower generation)|SQLite failure: `(file is not a database|database disk image is malformed|disk I\/O error))/;

let client: Client | null = null;
let isReplica = false;

/**
 * libsql client (module-cached). Env resolution, in precedence order:
 *
 * 1. `EVALS_DB_SYNC_URL` set → Turso **embedded replica**: local WAL file at
 *    {@link replicaPath} + background pull every 60 s; every write is
 *    forwarded synchronously to the Turso primary (read-your-writes locally).
 *    Requires `EVALS_DB_AUTH_TOKEN`.
 * 2. else `EVALS_DB_PATH` set → plain local file client, no sync (explicit
 *    offline/dev escape hatch; `:memory:` and `file:` URLs pass through).
 * 3. else → throw. Never silently create an empty default DB.
 */
export function getDb(): Client {
  if (client) return client;

  const syncUrl = process.env.EVALS_DB_SYNC_URL;
  if (syncUrl) {
    const authToken = process.env.EVALS_DB_AUTH_TOKEN;
    if (!authToken) {
      throw new Error("EVALS_DB_SYNC_URL is set but EVALS_DB_AUTH_TOKEN is missing");
    }
    const path = replicaPath();
    mkdirSync(dirname(path), { recursive: true });
    client = createClient({
      url: `file:${path}`,
      syncUrl,
      authToken,
      syncInterval: 60,
    });
    isReplica = true;
    return client;
  }

  const localPath = process.env.EVALS_DB_PATH;
  if (localPath) {
    const url =
      localPath === ":memory:" || localPath.startsWith("file:") ? localPath : `file:${localPath}`;
    client = createClient({ url });
    isReplica = false;
    return client;
  }

  throw new Error(
    "evals DB is not configured: set EVALS_DB_SYNC_URL + EVALS_DB_AUTH_TOKEN " +
      "(Turso embedded replica — see evals/.env) or EVALS_DB_PATH " +
      "(plain local file, offline/dev escape hatch)",
  );
}

/**
 * Test-only: drop the module-cached client so changed env vars take effect on
 * the next getDb() call.
 */
export function resetDbForTests(): void {
  if (client) {
    try {
      client.close();
    } catch {
      // already closed
    }
  }
  client = null;
  isReplica = false;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','done','failed','cancelled')),
  scenario_ids TEXT NOT NULL,
  config_ids TEXT NOT NULL,
  attempts_per_cell INTEGER NOT NULL DEFAULT 1,
  concurrency INTEGER NOT NULL DEFAULT 2,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES eval_runs(id),
  scenario_id TEXT NOT NULL,
  config_id TEXT NOT NULL,
  attempt_index INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','judging','passed','failed','error')),
  retries INTEGER NOT NULL DEFAULT 0,
  sandbox_id TEXT,
  api_url TEXT,
  task_ids TEXT NOT NULL DEFAULT '[]',
  score REAL,
  passed INTEGER,
  error TEXT,
  cost_usd REAL,
  duration_ms INTEGER,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE (run_id, scenario_id, config_id, attempt_index)
);

CREATE TABLE IF NOT EXISTS judgments (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  kind TEXT NOT NULL CHECK (kind IN ('llm','deterministic')),
  name TEXT NOT NULL,
  pass INTEGER NOT NULL,
  score REAL,
  reasoning TEXT,
  raw TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  kind TEXT NOT NULL,
  name TEXT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Last good models.dev payload (single row, id = 1). See src/cost/catalog.ts.
CREATE TABLE IF NOT EXISTS model_catalog_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fetched_at TEXT NOT NULL,
  etag TEXT,
  payload TEXT NOT NULL
);

-- Alias configs pinned to a concrete model once per run, at creation. See
-- src/runner/run-configs.ts.
CREATE TABLE IF NOT EXISTS eval_run_configs (
  run_id TEXT NOT NULL REFERENCES eval_runs(id),
  config_id TEXT NOT NULL,
  model_alias TEXT NOT NULL,
  resolved_model TEXT NOT NULL,
  catalog_fetched_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (run_id, config_id)
);

-- Harness configs: configs/index.ts seeds (source='seed') plus configs made or
-- edited through the API (source='user'). See src/db/harness-configs.ts.
CREATE TABLE IF NOT EXISTS harness_configs (
  id TEXT PRIMARY KEY,
  label TEXT,
  provider TEXT NOT NULL,
  model TEXT,
  model_alias TEXT,
  model_tier TEXT,
  env_json TEXT,
  source TEXT NOT NULL DEFAULT 'seed' CHECK (source IN ('seed', 'user')),
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_attempts_run ON attempts(run_id);
CREATE INDEX IF NOT EXISTS idx_judgments_attempt ON judgments(attempt_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_attempt ON artifacts(attempt_id);
`;

async function openSynced(): Promise<Client> {
  const db = getDb();
  if (isReplica) await db.sync();
  return db;
}

/**
 * {@link openSynced}, plus one fresh download when the local replica is
 * damaged. Every write goes to the primary, so the local files are disposable.
 */
async function openSyncedOrRebuild(): Promise<Client> {
  try {
    return await openSynced();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!DAMAGED_REPLICA.test(message)) throw err;
    const path = replicaPath();
    console.warn(`evals DB: replica at ${path} is damaged (${message}), downloading it again`);
    client?.close();
    client = null;
    // close() leaves the native background pull running until GC, and that pull
    // could write its old position into the new `-info` file.
    Bun.gc(true);
    for (const suffix of ["", "-info", "-shm", "-wal"]) rmSync(path + suffix, { force: true });
    return openSynced();
  }
}

export async function initDb(): Promise<Client> {
  // Replica: pull remote state BEFORE any DDL so CREATE-IF-NOT-EXISTS runs
  // against the synced schema (idempotent DDL then forwards to the primary
  // each boot — harmless).
  const db = await openSyncedOrRebuild();
  for (const stmt of SCHEMA.split(";")
    .map((s) => s.trim())
    .filter(Boolean)) {
    await db.execute(stmt);
  }
  for (const stmt of COLUMN_MIGRATIONS) {
    try {
      await db.execute(stmt);
    } catch {
      // column already exists
    }
  }
  if (isReplica) {
    // Embedded replicas must run WAL locally; anything else means the native
    // binding fell back to a non-replica build. Fail loudly.
    const res = await db.execute("PRAGMA journal_mode");
    const mode = String(res.rows[0]?.journal_mode ?? "");
    if (mode !== "wal") {
      throw new Error(`evals replica is not in WAL mode (journal_mode=${mode || "unknown"})`);
    }
    // Boot visibility: which local file backs the Turso replica (path only —
    // never the sync URL or auth token).
    console.log(`evals DB: Turso embedded replica at ${replicaPath()} (wal, sync every 60s)`);
  }
  return db;
}

/** Additive columns for DBs created before the column existed. */
const COLUMN_MIGRATIONS = [
  "ALTER TABLE eval_runs ADD COLUMN judge_model TEXT",
  "ALTER TABLE attempts ADD COLUMN cost_source TEXT",
  "ALTER TABLE attempts ADD COLUMN tokens_json TEXT",
  "ALTER TABLE attempts ADD COLUMN sandbox_json TEXT",
  "ALTER TABLE attempts ADD COLUMN timings_json TEXT",
  "ALTER TABLE attempts ADD COLUMN judge_cost_usd REAL",
  // v7 §10.1: per-member roster + cost snapshot (WorkerRosterEntry[]).
  "ALTER TABLE attempts ADD COLUMN workers_json TEXT",
  "ALTER TABLE judgments ADD COLUMN duration_ms INTEGER",
  "ALTER TABLE judgments ADD COLUMN cost_usd REAL",
  "ALTER TABLE judgments ADD COLUMN tokens_json TEXT",
  "ALTER TABLE judgments ADD COLUMN steps_json TEXT",
  // v8.0 OutcomeSpec v2: per-dimension judgment rows. Nullable, no default —
  // gate rows and all pre-v2 rows read back NULL on both.
  "ALTER TABLE judgments ADD COLUMN dimension TEXT",
  "ALTER TABLE judgments ADD COLUMN weight REAL",
  // Concrete model an attempt ran on (harness-reported, else the run's pin).
  "ALTER TABLE attempts ADD COLUMN resolved_model TEXT",
  // Reasoning effort (REASONING_EFFORT_OVERRIDE for the worker under test).
  // A config's default effort; NULL = the harness default.
  "ALTER TABLE harness_configs ADD COLUMN reasoning_effort TEXT",
  // The run's effective effort per config id, snapshotted at creation
  // ({"claude-opus":"high"}); NULL on runs created before efforts existed.
  "ALTER TABLE eval_runs ADD COLUMN efforts_json TEXT",
  // Opt-in api extension plan installed in each attempt's sandbox API (JSON); NULL = none.
  "ALTER TABLE eval_runs ADD COLUMN api_extension_json TEXT",
  // Effort the attempt's worker was launched with, and the one its harness
  // reported applying (agent latestModel). NULL = harness default / none reported.
  "ALTER TABLE attempts ADD COLUMN reasoning_effort TEXT",
  "ALTER TABLE attempts ADD COLUMN applied_reasoning_effort TEXT",
  // Phase 3 suite freeze: the scenario version an attempt ran at, and the suite
  // version ("1.0") when that scenario version belongs to the suite manifest.
  // NULL on pre-versioning rows and on off-suite runs.
  "ALTER TABLE attempts ADD COLUMN scenario_version INTEGER",
  "ALTER TABLE attempts ADD COLUMN suite_version TEXT",
  // Phase 3 status hygiene: why an `error` attempt is excluded from scores
  // ('cancelled' | 'harness-error'). The status CHECK on attempts cannot take a
  // 'cancelled' value additively, so the reason lives here and status stays 'error'.
  "ALTER TABLE attempts ADD COLUMN exclusion TEXT",
  // Phase 3 hard cost cap: the run's metered spend ceiling in USD; NULL = uncapped.
  "ALTER TABLE eval_runs ADD COLUMN max_metered_usd REAL",
  // Phase 9 scheduled runs: the preset a run was started from, the run an
  // automatic rerun confirms, and when the run's Slack summary went out.
  "ALTER TABLE eval_runs ADD COLUMN preset TEXT",
  "ALTER TABLE eval_runs ADD COLUMN rerun_of TEXT",
  "ALTER TABLE eval_runs ADD COLUMN summary_posted_at TEXT",
  // How many times boot resumed this run after a restart cut it (crash-loop guard).
  "ALTER TABLE eval_runs ADD COLUMN auto_resumes INTEGER NOT NULL DEFAULT 0",
];
