import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runMigrations } from "../be/migrations/runner";

test("migration 424 backfills scheduleId only for schedule-triggered workflow_runs and adds both partial indexes", () => {
  using db = new Database(":memory:");
  runMigrations(db);

  // Roll back migration 424 so pre-424 workflow_runs rows can be seeded before re-applying it.
  db.run("DROP INDEX idx_script_runs_schedule_started");
  db.run("DROP INDEX idx_workflow_runs_workflow_schedule_started");
  db.run('ALTER TABLE script_runs DROP COLUMN "scheduleId"');
  db.run('ALTER TABLE workflow_runs DROP COLUMN "scheduleId"');
  db.run("DELETE FROM _migrations WHERE name = '424_runs_schedule_id'");

  const now = new Date().toISOString();
  db.run(
    `INSERT INTO workflows (id, name, definition, triggers, enabled, createdAt, lastUpdatedAt)
     VALUES ('wf-m424', 'wf-m424', '{"nodes":[]}', '[]', 1, ?, ?)`,
    [now, now],
  );
  db.run(
    `INSERT INTO workflow_runs (id, workflowId, status, triggerType, triggerData, startedAt, lastUpdatedAt)
     VALUES
       ('run-sched', 'wf-m424', 'completed', 'schedule', '{"scheduleId":"sched-hist-1","scheduleName":"hourly"}', ?, ?),
       ('run-api-spoof', 'wf-m424', 'completed', 'api', '{"scheduleId":"sched-spoofed"}', ?, ?),
       ('run-manual-spoof', 'wf-m424', 'completed', 'manual', '{"scheduleId":"sched-spoofed"}', ?, ?),
       ('run-empty-id', 'wf-m424', 'completed', 'schedule', '{"scheduleId":""}', ?, ?),
       ('run-invalid-json', 'wf-m424', 'completed', 'schedule', 'not-json', ?, ?)`,
    [now, now, now, now, now, now, now, now, now, now],
  );

  // Re-apply migration 424 and run a second pass to verify idempotency.
  runMigrations(db);
  runMigrations(db);

  const rows = db
    .prepare<{ id: string; scheduleId: string | null }, []>(
      'SELECT id, "scheduleId" FROM workflow_runs ORDER BY id',
    )
    .all();
  const byId = new Map(rows.map((row) => [row.id, row.scheduleId]));

  expect(byId.get("run-sched")).toBe("sched-hist-1");
  expect(byId.get("run-api-spoof")).toBeNull();
  expect(byId.get("run-manual-spoof")).toBeNull();
  expect(byId.get("run-empty-id")).toBeNull();
  expect(byId.get("run-invalid-json")).toBeNull();

  const indexes = db
    .prepare<{ name: string }, []>(
      `SELECT name FROM sqlite_master
       WHERE type = 'index'
         AND name IN ('idx_script_runs_schedule_started', 'idx_workflow_runs_workflow_schedule_started')
       ORDER BY name`,
    )
    .all()
    .map((row) => row.name);
  expect(indexes).toEqual([
    "idx_script_runs_schedule_started",
    "idx_workflow_runs_workflow_schedule_started",
  ]);
});
