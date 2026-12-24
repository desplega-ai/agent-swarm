# Database retention runbook

## Defaults on new installs

A new install starts with retention on. On the boot that creates the database, the server stores these values as global config rows. They show in Settings → Configuration → Database and you edit them like any stored setting.

| Key | Default | Permanently deleted |
| --- | --- | --- |
| `SESSION_LOG_RETENTION_DAYS` | 30 | Session transcripts older than 30 days |
| `SCRIPT_RUNS_RETENTION_DAYS` | 30 | Finished script runs older than 30 days, with their journal |
| `EVENTS_RETENTION_DAYS` | 90 | Telemetry events older than 90 days |
| `AGENT_LOG_RETENTION_DAYS` | 90 | Task and agent history older than 90 days |
| `CONTEXT_VERSIONS_KEEP_LATEST` | 100 | Profile versions beyond the newest 100 per agent and field |
| `WORKFLOW_RUNS_RETENTION_DAYS` | 30 | Terminal workflow run trees finished more than 30 days ago, with their steps and unreferenced snapshots |
| `SESSION_TOKENS_RETENTION_DAYS` | 7 | Session tokens revoked or expired more than 7 days ago |
| `OBJECT_EVENTS_RETENTION_DAYS` | 90 | Events of PRs and issues older than 90 days |

The same boot also stores `WORKTREE_REAPER_MODE=on`, which is not a retention key (see [worktree-reaper.md](./worktree-reaper.md)).

These defaults delete for real: `DB_RETENTION_DRY_RUN` stays `false`. The sections below describe what each table loses.

- **An existing install does not change.** A database that already exists when the server boots gets no row, on upgrade or on any later boot. A restored backup or a copied database file counts as existing. Retention there stays off until you set it.
- **Turn a default off:** delete its key in Settings → Configuration (or `DELETE /api/config/{id}`). It stays off. The server stores the defaults once, when it creates the database, and never again.
- **Change a default:** edit the key. The accepted range is 1 through 1,000,000.
- **Start a new install without a default:** set the key in the deployment environment before the first boot. The server stores no row for a key the environment sets. `0` keeps that table's sweep off, and a value from 1 through 1,000,000 applies as is. Set `DB_RETENTION_DRY_RUN=true` there to make the stored defaults count rows without deleting them.
- **A stored row wins over the environment.** Setting a key in the environment after the first boot does not change a stored default. Edit or delete the row.
- **Import old data only after you choose the limits.** A new database holds no row old enough to delete. Rows you import with an old timestamp are deleted on the next hourly sweep.

## Permanent-loss warning

Database retention permanently deletes rows. Unsetting a retention key stops future sweeps. It cannot restore deleted rows. Activate retention only when you have verified backups for the data you need.

- `session_logs` deletion removes the line-by-line session transcript. Old task log views and resume preambles become empty.
- `agent_log` deletion removes task and agent state-transition history. Old activity timelines become empty.
- `events` deletion removes telemetry. Aggregate event counters become retention-window totals, not all-time totals. A newer event can retain a `parentEventId` for a deleted older event.
- `context_versions` deletion removes older profile history (SOUL, IDENTITY, TOOLS, CLAUDE.md, setup script, HEARTBEAT). The oldest surviving version's `previousVersionId` becomes `NULL`, and `context-diff` on it reports `predecessorPruned` instead of a diff. Rolling a field back past the kept window is no longer possible.
- `script_runs` deletion removes finished script runs: their stored source, args, output and error, plus their `script_run_journal` rows. Old run links and `get-script-run` return 404, list totals shrink, and audit scripts that read `script_runs` directly see only the kept window.
- `workflow_runs` deletion removes terminal run history, steps, approvals and wait states. Old run links return 404, history totals shrink, and expired runs cannot be retried. Tasks survive with their run/step links cleared. Human-free classification updates in bounded batches; usage reports can lag until the reclassification queue drains. Accepted trigger keys still replay their original run ID; they never execute again, even when that ID now returns 404.
- `session_tokens` deletion removes dead credentials: tokens revoked or expired before the window. Auth already rejects them, and no read lists them. A request with a deleted token gets the same 401 as before. Revoking a deleted token through `DELETE /api/sessions/tokens/{tokenId}` returns 403 instead of 204.
- `object_events` has a second rule that needs no key: rows 7 to 21 days old are deleted when no row in `links` names their PR or issue. It runs on every swarm, before the sweeps below, and not in a dry run. A deleted event does not come back: the provider sends a delivery once.

## Scope and safety boundary

The server sweeps only this closed code-reviewed list:

| Table | Policy | Retention key | Deleted data |
| --- | --- | --- | --- |
| `session_logs` | age | `SESSION_LOG_RETENTION_DAYS` | Session transcripts |
| `agent_log` | age | `AGENT_LOG_RETENTION_DAYS` | Task and agent history |
| `events` | age | `EVENTS_RETENTION_DAYS` | Telemetry events |
| `context_versions` | keep latest | `CONTEXT_VERSIONS_KEEP_LATEST` | Profile versions beyond the newest N per agent and field |
| `script_runs` | age, finished runs only | `SCRIPT_RUNS_RETENTION_DAYS` | Finished script runs and their journal |
| `workflow_runs` | age, expired terminal trees | `WORKFLOW_RUNS_RETENTION_DAYS` | Terminal runs, steps, approvals, waits and their unreferenced definition snapshots |
| `session_tokens` | days since revoked or expired | `SESSION_TOKENS_RETENTION_DAYS` | Revoked and expired session tokens |
| `object_events` | age | `OBJECT_EVENTS_RETENTION_DAYS` | What happened to PRs and issues |

Table and column names never come from configuration. An operator can set a retention value only. An unset key disables that table's sweep.

Workflow deletion and opt-in run retention both reclaim only snapshots referenced by
the deleted runs, after checking that no other run still references them. Unrelated
orphan snapshots are not swept. Snapshot age alone never makes a snapshot eligible.


- **age**: the value is whole days from 1 through 1,000,000. Rows older than the horizon are deleted, oldest first. Use at least seven days unless you have verified that a shorter window is suitable for your deployment.
- **keep latest**: the value is a count from 1 through 1,000,000. Within each `(agentId, field)`, only the newest N rows by `version` are kept. Age plays no part, so the only version of a rarely edited field is never deleted. The floor of 1 means the newest version of every field always survives, so the next edit still numbers itself from it. Each sweep deletes the deepest history first, so an interrupted sweep leaves every field's surviving versions contiguous. A version can be hundreds of KB, so this table's batches start at 50 rows and never exceed 100.
- **days since revoked or expired** (`session_tokens`): the value is whole days. A token whose `revokedAt` or `expiresAt` is older than the horizon is eligible, except an expired, unrevoked runtime token whose runtime row still exists: runtime rotation reads it. Child task tokens never outlive their parent token, so no live child loses its parent. Batches carry no order; on Postgres each batch reads the table sequentially and stops at the batch limit.
- **age, finished runs only** (`script_runs`): the value is whole days, measured on `startedAt`. Only rows whose `status` is `completed`, `failed`, `cancelled` or `aborted_limit` are eligible. A `running` or `paused` run is never deleted, however old, so the supervisor can still resume it. A run with an `idempotencyKey` is never deleted either, so a retried launch with the same key still gets its 409 instead of running twice. Workflow runs store `startedAt` as `YYYY-MM-DD HH:MM:SS` and inline runs as ISO strings, so the cutoff uses the space-separated form: a space-format row is compared exactly, and an ISO row dated on the cutoff's own day is kept until the next day's ticks, never deleted early. `script_run_journal` rows leave with their run through `ON DELETE CASCADE`, looked up on `idx_srj_runId`. Rows average about 30 KB and reach about 1.3 MB, so batches start at 100 rows and never exceed 500.

  Pick a horizon no shorter than the longest reader you rely on. The server itself needs no history: the supervisor reads only live runs, and citations check a run once, at write time. Saved scripts that query `script_runs` through `db-query` are another matter: the seeded `compound-insights` script looks back 3 days by default, but your own audit or reporting scripts may read weeks or months of past runs. Search your catalog for `script_runs` and check each window before you enable the sweep.

Not swept yet, opt-in candidate: `request_composition` (one 2–3 KB manifest per task session; readers tolerate missing rows, and `taskId` is indexed but `createdAt` is not, so it needs a `createdAt` index first).

To add a table, change the closed descriptor list in `src/be/db-retention.ts`, add a validator, catalog entry, metrics field, docs row, and parameterized tests in the same PR. Add a table only when its delete and its backlog `COUNT(*)` run on an index (the time column for an age table, the partition and rank columns for a keep-latest table), and its readers safely tolerate missing old rows. A new table also needs an `EXPLAIN QUERY PLAN` assertion in the retention tests, confirming the delete uses the index rather than a table scan.

An incoming foreign key needs extra care. With `foreign_keys = ON`, SQLite looks up the referencing rows of every deleted row, and without an index on the referencing column that lookup is a full table scan per deleted row. `context_versions.previousVersionId` references the same table with `ON DELETE SET NULL`, so it carries `idx_cv_previous_version` and the retention tests assert that index is used. Add the equivalent index, and an assertion for it, before admitting any other table with an incoming foreign key. `rowsDeleted` counts only the rows the sweep deleted, not the referencing rows the foreign key set to `NULL`.

### Workflow run policy

`WORKFLOW_RUNS_RETENTION_DAYS` accepts 1 to 1,000,000 whole days and is disabled
when unset (a new install stores 30). Age is measured from `finishedAt`, not start time: a long-running job
gets the full window after it finishes. Only `completed`, `failed`, `skipped` and
`cancelled` runs with a known finish time qualify. The cutoff uses SQLite's
space-separated datetime format, so legacy timestamps compare correctly; an ISO
timestamp on the cutoff day is kept conservatively until the following day.
Start with 30 days, or a longer window that covers your retry and audit needs.

A surviving parent step always retains every child attempt. A live, recent or
unknown-age descendant retains all its ancestors. Entirely expired terminal trees
are retired parent first, then their children in later batches. During an interrupted
sweep, an expired child whose parent has gone cannot restart: the existing lineage
guard rejects its retry. The next sweep finishes reclamation. Cycles and trees at
the lineage depth limit are kept for operator inspection.

The backlog and dry-run count report the **currently deletable frontier**: roots
and runs with no surviving parent step whose descendants all qualify. Descendants
become eligible after their parent leaves, so this is not a forecast of every row
that a complete tree drain will delete. A protected tree contributes no backlog
until it can be retired. Watch run-history growth as well as retention metrics.

Each batch starts at 10 runs, can shrink to 1 and never exceeds 100. A single write transaction
rechecks eligibility, unlinks surviving tasks, removes approvals and wait states,
deletes steps then runs, reclassifies at most 500 tasks, and reclaims only the
captured definition hashes that have no remaining run references. Snapshot deletion
is bounded to at most 100 candidates and happens immediately in that transaction.
Remaining task classification work is stored in `human_free_reclassify_queue`
in the same transaction. A rollback restores all these rows and the queue together.
No periodic global orphan sweep is introduced.
The trigger idempotency ledger is retained indefinitely, including its original
acceptance response; retention never frees an accepted key.

Eligibility and counts seek `idx_workflow_runs_retention`; recursive child checks
and incoming references use indexes. Task classification uses the existing bounded
classifier: at most one 500-task batch runs inline, and the background drain
processes the rest in separate transactions, yielding between batches. The queue
survives a restart. Usage reports can temporarily retain old human-free flags for
queued tasks; they converge once the queue is empty. Large task trees do not have
to finish reclassification before the expired run deletion commits.
The transaction shares the table's tick deadline and rolls back if it cannot commit
in time, then retries with a smaller run batch during catch-up. Run-tree eligibility
and unlinking directly linked tasks still require work proportional to those rows.
For this policy the statement
duration metric and adaptive sizer measure the batch transaction's work after lock
acquisition, including its reads and inline classification, not later queue draining.

There is no definition-switch history on the current schema. The proposed #2732
history must protect retained `fromHash` and `toHash` references in
`deleteOrphanedRunDefinitions` before it lands, and remove a deleted run's switch
rows before releasing those references. Existing `workflow_versions` embeds its
own snapshots and does not reference this content-addressed store.

## Activate retention

For an upgraded install with growing script history, set
`SCRIPT_RUNS_RETENTION_DAYS=30` in **Settings → Configuration → Database**
(or in the deployment environment if no stored value exists). This one setting
bounds finished, unkeyed run history and releases shared source rows when their
last run is deleted. Running, paused and idempotency-keyed runs remain protected.
Follow the dry-run steps below before enabling deletion on an existing backlog.

1. Verify that database backups include the history you need.
2. Set one retention key, for example `SESSION_LOG_RETENTION_DAYS=30` or `CONTEXT_VERSIONS_KEEP_LATEST=100`.
3. Set `DB_RETENTION_DRY_RUN=true`.
4. Wait for the hourly sweep. Watch `agentswarm.db.retention.backlog` and `agentswarm.db.retention.sweeps{outcome:error}` in your OTLP metrics backend, and `GET /api/metrics` for the same numbers. API stdout is not exported through OTLP, so a `[db-retention]` log line is not a monitoring surface — it is a local debugging aid only.
5. Confirm that the exact would-delete count and data-loss effect are acceptable.
6. Set `DB_RETENTION_DRY_RUN=false`.
7. Recheck the next sweep. Enable the remaining tables one at a time only after this is stable.

The sweep runs hourly once every enabled table is drained. While any table is undrained it runs again every `DB_RETENTION_CATCHUP_INTERVAL_MS` (default 60 s) instead of waiting for the next hourly tick. Each tick divides a `DB_RETENTION_TICK_BUDGET_MS` budget (default 30 s) evenly across the enabled tables, and rotates which table sweeps first each tick so one table's backlog cannot starve the others. Age tables delete oldest-first through the table's `createdAt` index (`script_runs` through `idx_script_runs_status_startedAt`), and `context_versions` deletes deepest-history-first through `idx_cv_agent_field`, in batches sized adaptively against `DB_RETENTION_MAX_STATEMENT_MS` (default 250 ms per statement, measured as driver execution time — waiting for the database lock does not count against it and cannot shrink the batch).

Each of the three tuning settings has its own accepted range: 1000–300000 ms for the tick budget, 5000–3600000 ms for the catch-up interval, 25–5000 ms for the statement target. The config API rejects a value outside the range, and a value set directly in the environment falls back to the default instead of taking effect.

A tick makes up to two passes. Pass 1 gives every enabled table its even slice. Pass 2 revisits the tables pass 1 left undrained, for as long as tick budget remains. So a table can be swept twice in one tick, and **each attempt emits its own sweep metric point and its own `db.retention.table` span**. Read `agentswarm.db.retention.sweeps` as one point per attempt, not one point per tick.

A table that pass 1 never reached — because a slower table ahead of it used the tick budget first — counts as undrained. It reports no sweep record for that tick, and it arms the catch-up tick. It never waits for the hourly timer.

A table counts as drained only when its closing `COUNT(*)` finds no row past its policy (older than the horizon, or beyond the newest N), so `drained` and `backlogRemaining` in `GET /api/metrics` always agree. A row that another process commits after the sweep's final `DELETE` therefore leaves the table undrained and arms catch-up, instead of going unnoticed until the next hourly tick.

A dry run is different: it deletes nothing, so its backlog can never shrink. It runs pass 1 only, and it never arms catch-up. A dry-run table therefore emits at most one sweep point per hourly tick — a table the tick budget never reached that hour emits none. Turn dry run off to make the drain converge.

A failed sweep stores its error message on `lastError` in `GET /api/metrics`. That message is passed through the shared secret scrubber first, so a credential inside a database error surfaces as `[REDACTED:<name>]`.

An errored table counts as undrained, the same as a table pass 1 never reached. It retries in pass 2 of the same tick, and again every `DB_RETENTION_CATCHUP_INTERVAL_MS` until it succeeds — there is no backoff. A persistent error therefore produces about two `outcome:error` sweep points per minute and a DELETE attempt against the database every catch-up interval, for as long as the error lasts.

An `outcome:error` point is not a zero-progress point. Every batch commits independently (one transaction for workflow runs, one autocommit `DELETE` for other tables), so a sweep that fails on a later batch has already deleted the rows of the batches before it. The error point reports exactly those rows and batches, and `cumulativeRowsDeleted` advances by them. `backlogRemaining` is the exception: it holds its previous value, because it is a gauge and zeroing it would read as drained.

Telemetry is best-effort. A broken OTLP exporter cannot fail a tick or turn a completed `DELETE` into a failed sweep: every span and metric call is wrapped, and a failure is logged once per tick and otherwise ignored.

## Monitoring

| # | Monitor | Query | Catches |
| --- | --- | --- | --- |
| 1 | Sweep errors | sum of `agentswarm.db.retention.sweeps` where `outcome = error`, grouped by `table`, above 0 over 2 h | A sweep that throws. Fires within 2 ticks. |
| 2 | Backlog not draining | max of `agentswarm.db.retention.backlog`, grouped by `table`; alert when the 6-hour change is ≥ 0 and the value is > 0 | Every silent non-completion: errors, a too-slow sweep, a regression to the old decay. Build this one first — it is stated in the operator's terms and does not depend on knowing the failure mode. |
| 3 | Sweep absent | no data for `agentswarm.db.retention.sweeps` for 3 h | The sweep stopped running: crashed timer, lost config, a pod that never started it. |
| 4 | Stall guard | max of `agentswarm.db.retention.slowest_statement_ms`, grouped by `table`, above 2000 over 1 h | The adaptive sizer failing to hold the statement bound, before the 10-second liveness probe notices. Only driver execution counts, so waiting for the database lock cannot raise this on its own. |

## Turn on the remaining tables

Enable tables one at a time, watching the monitors above before moving to the next:

1. Confirm the first table (see **Activate retention** above) is stable for at least 24 hours at steady state — its backlog stays near 0 across hourly ticks.
2. Turn on the smallest remaining table next; it is the cheapest way to prove budget division across 2 tables. Confirm both tables report a sweep record on the steady-state hourly ticks — neither starves the other. A table that reports no record for a tick was not reached inside the budget; it arms catch-up, so check that its backlog still falls across the following ticks.
3. Turn on the third table at a conservative retention horizon first, and confirm all 3 tables report a sweep record on steady-state hourly ticks before narrowing that horizon. Narrowing a horizon after the fact is a data-loss decision, not a default — get an explicit sign-off before doing it on a table holding a large backlog.

## Disk space and SQLite vacuuming

Script run source is stored once per SHA-256 hash in `script_run_sources`.
Saved, inline, nested and durable runs share that store; run detail and execution
still resolve the exact source. `script_runs.sourceHash` points at it, and the
legacy `script_runs.source` column is empty after migration. SQL readers that
need code should join `script_run_sources` on `sourceHash`.

On upgrade, the server moves existing sources in transactions of at most 25 runs,
clearing each legacy copy in the same transaction as its hash is recorded.
Committed batches survive interruption; the next boot resumes the remaining rows.
API startup requires the source table and hash column. If a custom
`MIGRATIONS_DIR` omits migration `342_script_run_sources.sql`, an older database
is rejected at startup with an instruction to include that migration. A database
that already has the source schema can still start without the migration files;
any pending source backfill resumes there too.
This does not rebuild `script_runs` or require a second full-size table. Allow
free space for a batch and its WAL; migration cannot start on a completely full
disk. Until space is vacuumed, freed pages are available for SQLite to reuse.

New databases use `auto_vacuum = INCREMENTAL` from creation.
`PRAGMA incremental_vacuum(2000)` runs after a non-dry-run sweep actually deletes
rows, reclaiming up to 2000 free pages without a full `VACUUM`. It does not run
while every policy is disabled, when a sweep finds nothing to delete, or during
dry run. In WAL mode, a checkpoint makes the reclaimed database-file size visible;
long-lived readers can delay that checkpoint and keep WAL space in use.

Existing databases keep their vacuum mode. Check it with `PRAGMA auto_vacuum`:
`0` is NONE and `2` is INCREMENTAL. Converting NONE requires a one-time blocking
`VACUUM`, with temporary free disk space potentially up to twice the database
size. Schedule it offline in a maintenance window after verifying backups. The
server never runs a full `VACUUM` automatically.

```sql
PRAGMA auto_vacuum = INCREMENTAL;
VACUUM;
```

For a smaller copy without changing the active file, plan an offline `VACUUM INTO` operation and verify the backup and cutover procedure first.

## Rollback

Unset the affected retention key. The table stops sweeping on its next tick, and a pending catch-up tick finds nothing to do and cancels itself. Keep `DB_RETENTION_DRY_RUN=true` if you need to inspect candidates without deletion. Restoration of already-deleted rows requires an operator backup.
