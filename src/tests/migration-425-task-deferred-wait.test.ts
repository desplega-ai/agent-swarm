import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runMigrations } from "../be/migrations/runner";

test("migration 425 backfills each deferred task's newest booked wait", () => {
  using db = new Database(":memory:");
  runMigrations(db);

  // Roll back migration 425 so pre-425 rows can be seeded before re-applying it.
  db.run('ALTER TABLE agent_tasks DROP COLUMN "deferredWait"');
  db.run("DELETE FROM _migrations WHERE name = '425_task_deferred_wait'");

  const at = (minute: number) => `2026-12-01T10:0${minute}:00.000Z`;
  for (const [id, deferredAt] of [
    ["pr-waiter", at(0)],
    ["task-waiter", at(0)],
    ["redeferred", at(0)],
    ["time-only", at(0)],
    ["never-deferred", null],
  ] as const) {
    db.run(
      `INSERT INTO agent_tasks (id, task, status, createdAt, lastUpdatedAt, deferredAt)
       VALUES (?, 't', 'completed', ?, ?, ?)`,
      [id, at(0), at(0), deferredAt],
    );
  }
  for (const [id, parent, minute] of [
    ["s-pr", "pr-waiter", 1],
    ["s-tasks", "task-waiter", 1],
    ["s-old", "redeferred", 1],
    ["s-new", "redeferred", 2],
    ["s-timer", "time-only", 1],
  ] as const) {
    db.run(
      `INSERT INTO scheduled_tasks (id, name, scheduleType, taskTemplate, parentTaskId, createdAt, lastUpdatedAt)
       VALUES (?, ?, 'one_time', 'wake', ?, ?, ?)`,
      [id, id, parent, at(minute), at(minute)],
    );
  }
  const eventWait = `INSERT INTO deferred_event_waits (scheduleId, source, event, matchKey, matchJson)
    VALUES (?, 'github', ?, ?, ?)`;
  db.run(eventWait, ["s-pr", "vcs.pr.merged", "k1", '{"repo":"upstream/widget","number":7}']);
  db.run(eventWait, ["s-new", "vcs.pr.checks_done", "k2", '{"repo":"o/r","number":3}']);
  db.run("INSERT INTO deferred_task_waits (scheduleId, eventName) VALUES (?, 'settled')", [
    "s-tasks",
  ]);
  db.run("INSERT INTO deferred_task_waits (scheduleId, eventName) VALUES (?, 'settled')", [
    "s-old",
  ]);

  runMigrations(db);

  const waits = Object.fromEntries(
    db
      .prepare<{ id: string; deferredWait: string | null }, []>(
        'SELECT id, "deferredWait" FROM agent_tasks',
      )
      .all()
      .map((row) => [row.id, row.deferredWait && JSON.parse(row.deferredWait)]),
  );
  expect(waits).toEqual({
    "pr-waiter": {
      kind: "event",
      source: "github",
      event: "vcs.pr.merged",
      repo: "upstream/widget",
      number: 7,
    },
    "task-waiter": { kind: "tasks" },
    redeferred: {
      kind: "event",
      source: "github",
      event: "vcs.pr.checks_done",
      repo: "o/r",
      number: 3,
    },
    "time-only": null,
    "never-deferred": null,
  });
});
