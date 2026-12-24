import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, getDbClient, initDb } from "../be/db";
import {
  _getLastSweepOrderForTests,
  DB_RETENTION_TABLES,
  getDbRetentionStats,
  resetDbRetentionForTests,
  runDbRetentionTick,
  startDbRetention,
  stopDbRetention,
} from "../be/db-retention";
import { DB_RETENTION_ENV_KEYS } from "../be/db-retention-keys";
import { MAX_DB_RETENTION_DAYS } from "../be/swarm-config-guard";

const TEST_DB_PATH = "./test-db-retention.sqlite";
const NOW = new Date("2026-08-23T12:00:00.000Z");
const RETENTION_KEYS = DB_RETENTION_TABLES.map((table) => table.envKey);
/**
 * Plain time-horizon tables. Count-based context_versions and status-filtered
 * script_runs have their own suites.
 */
const AGE_TABLES = DB_RETENTION_TABLES.filter(
  (table) => table.policy === "age" && !("terminalStatuses" in table),
);
type AgeTable = (typeof AGE_TABLES)[number];
const TUNING_KEYS = [
  "DB_RETENTION_TICK_BUDGET_MS",
  "DB_RETENTION_CATCHUP_INTERVAL_MS",
  "DB_RETENTION_MAX_STATEMENT_MS",
];

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"])
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => undefined);
}

async function insertRow(table: AgeTable["table"], id: string, createdAt: string): Promise<void> {
  const client = getDbClient();
  if (table === "session_logs") {
    await client.run(
      "INSERT INTO session_logs (id, sessionId, iteration, cli, content, lineNumber, createdAt) VALUES (?, ?, 0, 'bun', 'log', 1, ?)",
      [id, `session-${id}`, createdAt],
    );
    return;
  }
  if (table === "agent_log") {
    await client.run("INSERT INTO agent_log (id, eventType, createdAt) VALUES (?, 'test', ?)", [
      id,
      createdAt,
    ]);
    return;
  }
  if (table === "object_events") {
    await client.run(
      "INSERT INTO object_events (id, kind, ref, verb, occurredAt, source, dedupKey, createdAt) VALUES (?, 'issue', 'r', 'opened', ?, 'webhook', ?, ?)",
      [id, createdAt, id, createdAt],
    );
    return;
  }
  await client.run(
    "INSERT INTO events (id, category, event, source, createdAt) VALUES (?, 'test', 'retention.test', 'test', ?)",
    [id, createdAt],
  );
}

/** Bulk-insert `count` session_logs rows via a recursive CTE — far cheaper than one INSERT per row. */
async function bulkInsertSessionLogs(
  idPrefix: string,
  count: number,
  createdAt: string,
): Promise<void> {
  await getDbClient().run(
    `WITH RECURSIVE candidates(value) AS (
       SELECT 1
       UNION ALL
       SELECT value + 1 FROM candidates WHERE value < ${count}
     )
     INSERT INTO session_logs (id, sessionId, iteration, cli, content, lineNumber, createdAt)
     SELECT '${idPrefix}-' || value, '${idPrefix}-session', 0, 'bun', 'log', value, ?
     FROM candidates`,
    [createdAt],
  );
}

async function countRows(table: (typeof DB_RETENTION_TABLES)[number]["table"]): Promise<number> {
  const row = await getDbClient().get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return row?.count ?? 0;
}

/**
 * The catch-up interval's valid minimum is 5s, and waiting it out in real time
 * made the catch-up tests the slowest in the suite. While compression is on, a
 * timer for exactly that interval fires after {@link COMPRESSED_CATCHUP_MS}
 * and is recorded, so tests still pin that the sweep asked for the configured
 * interval. Every other timer keeps its real delay.
 */
const CATCHUP_INTERVAL_MS = 5_000;
const COMPRESSED_CATCHUP_MS = 100;
const realSetTimeout = globalThis.setTimeout;
let requestedCatchupDelays: number[] = [];

function compressCatchupTimers(): void {
  requestedCatchupDelays = [];
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === CATCHUP_INTERVAL_MS) {
      requestedCatchupDelays.push(delay);
      return realSetTimeout(handler, COMPRESSED_CATCHUP_MS, ...args);
    }
    return realSetTimeout(handler, delay, ...args);
  }) as typeof setTimeout;
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(25);
  }
}

beforeAll(async () => {
  closeDb();
  await removeDbFiles();
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  await resetDbRetentionForTests();
  closeDb();
  await removeDbFiles();
});

beforeEach(async () => {
  await resetDbRetentionForTests();
  for (const table of DB_RETENTION_TABLES) await getDbClient().run(`DELETE FROM ${table.table}`);
  for (const key of [...RETENTION_KEYS, "DB_RETENTION_DRY_RUN", ...TUNING_KEYS])
    delete process.env[key];
});

afterEach(async () => {
  await stopDbRetention();
  globalThis.setTimeout = realSetTimeout;
});

describe("DB retention", () => {
  test("keeps the closed allowlist limited to the eight approved tables", () => {
    expect(DB_RETENTION_TABLES.map((table) => table.table)).toEqual([
      "session_logs",
      "agent_log",
      "events",
      "context_versions",
      "script_runs",
      "workflow_runs",
      "session_tokens",
      "object_events",
    ]);
    expect([...DB_RETENTION_ENV_KEYS]).toEqual(RETENTION_KEYS);
  });

  test("is opt-in and rejects invalid retention windows", async () => {
    for (const table of AGE_TABLES)
      await insertRow(table.table, `${table.table}-old`, "2026-08-01T00:00:00.000Z");
    process.env.SESSION_LOG_RETENTION_DAYS = "0";
    process.env.AGENT_LOG_RETENTION_DAYS = "abc";
    process.env.EVENTS_RETENTION_DAYS = "-1";

    await runDbRetentionTick({ now: NOW });

    for (const table of AGE_TABLES) expect(await countRows(table.table)).toBe(1);
  });

  test("sweeps only enabled tables and preserves rows at or after the ISO cutoff", async () => {
    const cutoff = "2026-08-22T12:00:00.000Z";
    for (const table of AGE_TABLES) {
      await insertRow(table.table, `${table.table}-old`, "2026-08-22T11:59:59.999Z");
      await insertRow(table.table, `${table.table}-cutoff`, cutoff);
    }
    process.env.SESSION_LOG_RETENTION_DAYS = "1";

    await runDbRetentionTick({ now: NOW });

    expect(await countRows("session_logs")).toBe(1);
    expect(await countRows("agent_log")).toBe(2);
    expect(await countRows("events")).toBe(2);
    expect(await getDbRetentionStats().sessionLogs).toMatchObject({
      rowsDeleted: 1,
      dryRun: false,
    });
  });

  test("never deletes old rows from critical tables", async () => {
    const old = "2020-01-01T00:00:00.000Z";
    const client = getDbClient();
    await client.run(
      "INSERT INTO agents (id, name, status, createdAt, lastUpdatedAt) VALUES ('critical-agent', 'Critical', 'idle', ?, ?)",
      [old, old],
    );
    await client.run(
      "INSERT INTO agent_tasks (id, task, status, source, createdAt, lastUpdatedAt) VALUES ('critical-task', 'keep', 'completed', 'mcp', ?, ?)",
      [old, old],
    );
    await client.run(
      "INSERT INTO agent_memory (id, scope, name, content, source, createdAt, accessedAt) VALUES ('critical-memory', 'swarm', 'keep', 'keep', 'manual', ?, ?)",
      [old, old],
    );
    await client.run(
      "INSERT INTO permission_audit (id, ts, principalType, verb, decision, source) VALUES ('critical-audit', ?, 'operator', 'config.read', 'allow', 'http')",
      [old],
    );
    for (const table of DB_RETENTION_TABLES) process.env[table.envKey] = "1";

    await runDbRetentionTick({ now: NOW });

    for (const table of ["agents", "agent_tasks", "agent_memory", "permission_audit"]) {
      const row = await client.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM ${table} WHERE id LIKE 'critical-%'`,
      );
      expect(row?.count).toBe(1);
    }
  });

  test("dry run reports candidates without deleting any enabled table rows", async () => {
    for (const table of AGE_TABLES) {
      process.env[table.envKey] = "1";
      await insertRow(table.table, `${table.table}-old`, "2026-08-01T00:00:00.000Z");
    }
    process.env.DB_RETENTION_DRY_RUN = "true";

    await runDbRetentionTick({ now: NOW });

    for (const table of AGE_TABLES) expect(await countRows(table.table)).toBe(1);
    // A dry run is a single indexed COUNT(*): rowsDeleted is always 0, and the
    // candidate count lives in backlogRemaining instead.
    expect(getDbRetentionStats()).toMatchObject({
      sessionLogs: { rowsDeleted: 0, backlogRemaining: 1, dryRun: true },
      agentLog: { rowsDeleted: 0, backlogRemaining: 1, dryRun: true },
      events: { rowsDeleted: 0, backlogRemaining: 1, dryRun: true },
    });
  });

  test("uses dry run when the deployed dry-run value is invalid", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    process.env.DB_RETENTION_DRY_RUN = "treu";
    await insertRow("session_logs", "invalid-dry-run-old", "2026-08-01T00:00:00.000Z");

    await runDbRetentionTick({ now: NOW });

    expect(await countRows("session_logs")).toBe(1);
    expect(getDbRetentionStats().sessionLogs).toMatchObject({
      rowsDeleted: 0,
      backlogRemaining: 1,
      dryRun: true,
    });
  });

  test("rejects an excessive window without aborting later table sweeps", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = String(MAX_DB_RETENTION_DAYS + 1);
    process.env.AGENT_LOG_RETENTION_DAYS = "1";
    await insertRow("session_logs", "oversized-window", "2026-08-01T00:00:00.000Z");
    await insertRow("agent_log", "valid-window", "2026-08-01T00:00:00.000Z");

    await runDbRetentionTick({ now: NOW });

    expect(await countRows("session_logs")).toBe(1);
    expect(await countRows("agent_log")).toBe(0);
  });

  test("shutdown cancels an in-flight sweep between batches and waits for it", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    // Large enough that, even with the adaptive sizer ramping toward its
    // 2,000-row ceiling, dozens of batches (each separated by a 25ms yield)
    // are needed — giving the polling loop below a wide window to observe a
    // partial delete and interrupt before the sweep fully drains.
    await bulkInsertSessionLogs("shutdown", 50_000, "2026-08-01T00:00:00.000Z");

    const tick = runDbRetentionTick({ now: NOW });
    while ((await countRows("session_logs")) === 50_000) {
      await Bun.sleep(1);
    }
    await stopDbRetention();
    await tick;

    const remaining = await countRows("session_logs");
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(50_000);
    await Bun.sleep(20);
    expect(await countRows("session_logs")).toBe(remaining);
  });

  test("runs the first lifecycle tick immediately and can stop cleanly", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    await insertRow("session_logs", "lifecycle-old", "2026-08-01T00:00:00.000Z");

    await startDbRetention(60_000);

    expect(await countRows("session_logs")).toBe(0);
    await stopDbRetention();
  });

  test("convergence: drains the backlog without a tick decaying below the previous one", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    await bulkInsertSessionLogs("converge", 30_000, "2026-08-01T00:00:00.000Z");

    const perTickDeletes: number[] = [];
    for (let ticks = 0; ticks < 20; ticks++) {
      await runDbRetentionTick({ now: NOW });
      const stats = getDbRetentionStats().sessionLogs;
      perTickDeletes.push(stats?.rowsDeleted ?? 0);
      if (stats?.drained) break;
    }

    expect(await countRows("session_logs")).toBe(0);
    expect(getDbRetentionStats().sessionLogs?.drained).toBe(true);
    // Direct regression test for the old geometric decay (55,181 -> 340 over
    // 5 ticks): once the sweep is running, only the final partial tick may
    // delete fewer rows than the one before it.
    for (let i = 1; i < perTickDeletes.length - 1; i++) {
      expect(perTickDeletes[i]).toBeGreaterThanOrEqual(perTickDeletes[i - 1]!);
    }
  });

  test("no starvation: an oversized session_logs backlog does not block the other tables", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    process.env.AGENT_LOG_RETENTION_DAYS = "1";
    process.env.EVENTS_RETENTION_DAYS = "1";
    process.env.DB_RETENTION_TICK_BUDGET_MS = "1000"; // minimum allowed budget

    await bulkInsertSessionLogs("starve", 200_000, "2026-08-01T00:00:00.000Z");
    await insertRow("agent_log", "agent-log-1", "2026-08-01T00:00:00.000Z");
    await insertRow("events", "events-1", "2026-08-01T00:00:00.000Z");

    await runDbRetentionTick({ now: NOW });

    expect(getDbRetentionStats().agentLog?.batches).toBeGreaterThanOrEqual(1);
    expect(getDbRetentionStats().events?.batches).toBeGreaterThanOrEqual(1);
  });

  test("rotation: each table sweeps first across an equal share of ticks", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    process.env.AGENT_LOG_RETENTION_DAYS = "1";
    process.env.EVENTS_RETENTION_DAYS = "1";
    process.env.OBJECT_EVENTS_RETENTION_DAYS = "1";

    const firstCounts: Partial<Record<string, number>> = {};
    for (let tick = 0; tick < 2 * AGE_TABLES.length; tick++) {
      await runDbRetentionTick({ now: NOW });
      const order = _getLastSweepOrderForTests();
      const first = order[0]!;
      firstCounts[first] = (firstCounts[first] ?? 0) + 1;
    }

    for (const table of AGE_TABLES) {
      expect(firstCounts[table.metricsKey]).toBe(2);
    }
  });

  test("a table the tick budget never reached still arms catch-up", async () => {
    // Regression: pass 1 breaks out at the global deadline, so tables behind a
    // slow leading one are never entered. They used to be absent from the
    // undrained set, which left catch-up unarmed and made them wait for the
    // hourly timer.
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    process.env.AGENT_LOG_RETENTION_DAYS = "1";
    process.env.EVENTS_RETENTION_DAYS = "1";
    process.env.DB_RETENTION_TICK_BUDGET_MS = "1000"; // minimum allowed budget
    process.env.DB_RETENTION_CATCHUP_INTERVAL_MS = "5000"; // minimum allowed interval
    compressCatchupTimers();

    // tickCount becomes 1 on the tick below, so the rotation starts at index 1:
    // [agent_log, events, session_logs].
    const client = getDbClient();
    // One row under the initial batch size, so agent_log drains in a single
    // batch and never adds ITSELF to the undrained set. Catch-up can then only
    // be armed by the tables pass 1 skipped — which is what this test is for.
    for (let i = 0; i < 499; i++) {
      await insertRow("agent_log", `slow-batch-${i}`, "2026-08-01T00:00:00.000Z");
    }
    await insertRow("events", "skipped-event", "2026-08-01T00:00:00.000Z");
    await insertRow("session_logs", "skipped-log", "2026-08-01T00:00:00.000Z");

    // Make agent_log's first DELETE batch overrun the whole tick budget on its
    // own. Deterministic, not a sleep: every deleted row drives one unindexed
    // LIKE scan over a 90k-row probe table that retention never touches. That
    // measured ~2.9s for the batch against a 1000ms budget on CI-class
    // hardware, so the overrun has roughly 3x of headroom.
    await client.run(
      "CREATE TABLE IF NOT EXISTS retention_slow_probe (id INTEGER PRIMARY KEY, payload TEXT)",
    );
    await client.run("DELETE FROM retention_slow_probe");
    await client.run(
      `WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 90000)
       INSERT INTO retention_slow_probe (id, payload) SELECT value, 'payload-' || value FROM n`,
    );
    await client.run(
      `CREATE TRIGGER agent_log_slow_probe BEFORE DELETE ON agent_log
       BEGIN SELECT COUNT(*) FROM retention_slow_probe WHERE payload LIKE '%no-such-needle%'; END`,
    );
    try {
      await runDbRetentionTick({ now: NOW });
    } finally {
      // Dropping the trigger is what matters — it is the only thing that makes
      // a later agent_log DELETE slow. The probe TABLE stays: bun:sqlite's
      // cached DELETE statement still references it through the trigger, so
      // DROP TABLE raises SQLITE_LOCKED. It is not a retention table, and
      // afterAll deletes the whole test database anyway.
      await client.run("DROP TRIGGER agent_log_slow_probe");
    }

    // The budget is gone by the time pass 1 reaches the tables behind
    // agent_log: they are never entered, so they have no stats at all.
    expect(_getLastSweepOrderForTests()[0]).toBe("agentLog");
    expect(getDbRetentionStats().sessionLogs).toBeUndefined();
    expect(await countRows("session_logs")).toBe(1);

    // Catch-up must still be armed for them, on the configured interval. The
    // trigger is gone, so the (compressed) catch-up tick drains what pass 1
    // skipped.
    expect(requestedCatchupDelays).toEqual([CATCHUP_INTERVAL_MS]);
    await waitFor(() => getDbRetentionStats().sessionLogs?.rowsDeleted === 1, 9_000);
    expect(getDbRetentionStats().sessionLogs?.rowsDeleted).toBe(1);
    expect(await countRows("session_logs")).toBe(0);
  }, 40_000);

  test("a row that lands after a sub-limit delete keeps the table undrained and arms catch-up", async () => {
    // Regression: `drained` used to be derived from the last DELETE's row
    // count ("changed fewer rows than the LIMIT it used"). Every batch
    // autocommits, so a concurrent writer can commit an already-expired row
    // between that DELETE and the COUNT(*). The sweep then published
    // drained: true next to backlogRemaining > 0, dropped the table from the
    // undrained set, and left catch-up unarmed until the hourly tick.
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    process.env.DB_RETENTION_CATCHUP_INTERVAL_MS = "5000"; // minimum allowed interval
    compressCatchupTimers();
    const client = getDbClient();
    await insertRow("session_logs", "race-seed", "2026-08-01T00:00:00.000Z");

    // Stands in for that concurrent writer, deterministically: every
    // autocommitted retention DELETE lands one fresh expired row. Each batch
    // stays sub-limit (1 deleted < 500 requested) while the indexed backlog
    // is never empty — exactly the disagreement the finding describes.
    await client.run(
      `CREATE TRIGGER session_logs_late_arrival AFTER DELETE ON session_logs
       BEGIN
         INSERT INTO session_logs (id, sessionId, iteration, cli, content, lineNumber, createdAt)
         VALUES ('race-late-' || hex(randomblob(8)), 'race-session', 0, 'bun', 'log', 1, '2026-08-01T00:00:00.000Z');
       END`,
    );
    try {
      await runDbRetentionTick({ now: NOW });

      const stats = getDbRetentionStats().sessionLogs;
      expect(stats?.backlogRemaining).toBeGreaterThan(0);
      expect(stats?.drained).toBe(false);
      // The invariant the finding is about: the two can never disagree.
      expect(stats?.drained).toBe(stats?.backlogRemaining === 0);
      const afterFirstTick = stats?.at;

      // Still undrained means catch-up is armed. A second tick must run on the
      // 5s catch-up interval — no hourly timer, no manual runDbRetentionTick.
      expect(requestedCatchupDelays).toEqual([CATCHUP_INTERVAL_MS]);
      await waitFor(() => getDbRetentionStats().sessionLogs?.at !== afterFirstTick, 7_500);
      expect(getDbRetentionStats().sessionLogs?.at).not.toBe(afterFirstTick);
    } finally {
      // Stop the (permanently undrained) catch-up loop before removing the
      // trigger that every later DELETE on this table would otherwise fire.
      await stopDbRetention();
      await client.run("DROP TRIGGER session_logs_late_arrival");
    }
  }, 25_000);

  test("catch-up scheduling runs a second tick without waiting for the hourly interval, and shutdown cancels a pending one", async () => {
    process.env.SESSION_LOG_RETENTION_DAYS = "1";
    process.env.DB_RETENTION_TICK_BUDGET_MS = "1000"; // minimum allowed budget
    process.env.DB_RETENTION_CATCHUP_INTERVAL_MS = "5000"; // minimum allowed interval
    compressCatchupTimers();
    await bulkInsertSessionLogs("catchup", 200_000, "2026-08-01T00:00:00.000Z");

    await runDbRetentionTick({ now: NOW });
    expect(getDbRetentionStats().sessionLogs?.drained).toBe(false);
    const afterFirstTick = getDbRetentionStats().sessionLogs?.at;

    // A catch-up tick is armed on the configured 5s interval (compressed
    // here), and (given the same 1000ms budget) needs up to another ~1s to
    // complete and write its stats record — wait for it to confirm it ran on
    // its own, without a manual runDbRetentionTick call and without waiting
    // for the (much longer) hourly interval.
    expect(requestedCatchupDelays).toEqual([CATCHUP_INTERVAL_MS]);
    await waitFor(() => getDbRetentionStats().sessionLogs?.at !== afterFirstTick, 7_500);
    const afterCatchup = getDbRetentionStats().sessionLogs?.at;
    expect(afterCatchup).not.toBe(afterFirstTick);

    if (getDbRetentionStats().sessionLogs?.drained === false) {
      // Another catch-up timer is now pending from the tick above; stop it
      // before it fires and confirm it never runs. The wait is many times the
      // compressed interval.
      await stopDbRetention();
      const afterStop = getDbRetentionStats().sessionLogs?.at;
      await Bun.sleep(COMPRESSED_CATCHUP_MS * 10);
      expect(getDbRetentionStats().sessionLogs?.at).toBe(afterStop);
    }
  }, 25_000);
});
