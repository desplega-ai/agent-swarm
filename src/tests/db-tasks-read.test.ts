import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as db from "../be/db";

beforeEach(async () => {
  db.initDb(":memory:");
  await db
    .getDbClient()
    .run(
      "INSERT INTO users (id, name, createdAt, lastUpdatedAt) VALUES ('requester', 'Requester', '2026-01-01', '2026-01-01')",
    );
  for (const [id, status, taskType, tags, requester, updated, priority] of [
    ["a", "pending", null, "[]", null, "03", 10],
    ["b", "completed", "feature", '["blue"]', "requester", "02", 50],
    ["c", "pending", "feature", '["blue"]', "requester", "03", 90],
    ["h", "pending", "heartbeat", "[]", null, "04", 50],
    ["t", "pending", null, '["heartbeat"]', null, "05", 50],
    ["k", "pending", "heartbeat-checklist", "[]", null, "06", 50],
    ["z", "pending", "boot-triage", "[]", null, "07", 50],
  ] as const) {
    await db.getDbClient().run(
      `INSERT INTO agent_tasks (id, task, status, source, taskType, tags, requestedByUserId,
       createdAt, lastUpdatedAt, priority, "key") VALUES (?, ?, ?, 'api', ?, ?, ?, ?, ?, ?, 'shared/demo/')`,
      [
        id,
        `needle ${id}`,
        status,
        taskType,
        tags,
        requester,
        "2026-01-01",
        `2026-01-${updated}`,
        priority,
      ],
    );
  }
});
afterEach(() => db.closeDb());

test("unfiltered small pages use the lastUpdatedAt index without planner statistics", async () => {
  const client = db.getDbClient();
  for (const includeHeartbeat of [false, true]) {
    for (const limit of [1, 5, 50]) {
      const query = spyOn(client, "query");
      let sql = "";
      let params: unknown[] = [];
      try {
        await db.getAllTasks({ limit, includeHeartbeat });
        [sql, params = []] = query.mock.calls.find(([s]) => s.includes("WITH page AS"))!;
      } finally {
        query.mockRestore();
      }
      const plan = await client.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params);
      expect(plan.map((row) => row.detail).join("\n")).toContain(
        "SCAN agent_tasks USING INDEX idx_agent_tasks_last_updated",
      );
    }
  }
});

test("readyOnly filters dependencies in SQL before pagination and matches count", async () => {
  await db.getDbClient().run("UPDATE agent_tasks SET dependsOn = '[\"a\"]' WHERE id = 'c'");
  // c is blocked by pending a, so SQL skips c before LIMIT 1 and returns a.
  expect((await db.getAllTasks({ readyOnly: true, limit: 1 })).map((t) => t.id)).toEqual(["a"]);
  expect(
    (await db.getAllTasks({ readyOnly: true, limit: 1 }, { slim: true })).map((t) => t.id),
  ).toEqual(["a"]);
  expect((await db.getAllTasks({ readyOnly: true, limit: 1, offset: 1 })).map((t) => t.id)).toEqual(
    ["b"],
  );
  expect(await db.getTasksCount({ readyOnly: true })).toBe(2);

  // Completed prerequisite makes c ready again.
  await db.getDbClient().run("UPDATE agent_tasks SET status = 'completed' WHERE id = 'a'");
  expect((await db.getAllTasks({ readyOnly: true, limit: 1 })).map((t) => t.id)).toEqual(["c"]);
  expect(await db.getTasksCount({ readyOnly: true })).toBe(3);

  // Skipped prerequisite also satisfies dependsOn.
  await db.getDbClient().run("UPDATE agent_tasks SET status = 'skipped' WHERE id = 'a'");
  expect((await db.getAllTasks({ readyOnly: true, limit: 1 })).map((t) => t.id)).toEqual(["c"]);
  expect(await db.getTasksCount({ readyOnly: true })).toBe(3);
});

test("row defaults, malformed guarded JSON and slim preview remain unchanged", async () => {
  await db
    .getDbClient()
    .run(
      "UPDATE agent_tasks SET task = ?, followUpConfig = '{', routingAffinity = '{' WHERE id = 'a'",
      ["x".repeat(400)],
    );
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const task = await db.getTaskById("a");
    expect(task).toMatchObject({
      tags: [],
      dependsOn: [],
      slackReplySent: false,
      wasPaused: false,
      routingAffinityInvalid: true,
    });
    expect(task?.followUpConfig).toBeUndefined();
    expect(task?.requestedByUserId).toBeUndefined();
    const slim = (await db.getAllTasks({ search: "a" }, { slim: true }))[0];
    expect(slim?.task.length).toBeLessThanOrEqual(301);
    expect(slim).not.toHaveProperty("output");
    expect(await db.getTaskById("missing")).toBeNull();
  } finally {
    warning.mockRestore();
  }
});
