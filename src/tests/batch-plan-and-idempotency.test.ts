import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getDbClient,
  getUnassignedPoolTasks,
  getUnassignedTaskIdsForAgent,
  initDb,
} from "../be/db";
import { recordAcceptedTaskBatchCreate, recordAcceptedTaskCreate } from "../be/db/task-idempotency";
import { IdempotencyKeyTakenError } from "../be/db/workflow-idempotency";
import { getStorage } from "../be/storage";
import { handleTasks } from "../http/tasks";
import {
  executeAtomicBatchPlan,
  finalizePreparedBatchDependencies,
  validateAndOrderTaskPlan,
  validateExternalDependencies,
} from "../tasks/batch-plan";

type TestResponse = {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
};

async function postBatch(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<TestResponse> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
  req.method = "POST";
  req.url = "/api/tasks/batch";
  req.headers = { "content-type": "application/json", ...headers };
  let status = 200;
  let text = "";
  const respHeaders: Record<string, string> = {};
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      respHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  expect(
    await handleTasks(req, res, ["api", "tasks", "batch"], new URLSearchParams(), undefined),
  ).toBe(true);
  return { status, headers: respHeaders, body: JSON.parse(text) as Record<string, unknown> };
}

describe("batch-plan and task-idempotency hardening", () => {
  beforeEach(() => {
    initDb(":memory:");
  });

  afterEach(() => {
    closeDb();
  });

  // B4: Both recorders translate raw PostgreSQL SQLSTATE 23505 (with no SQLite text)
  // into IdempotencyKeyTakenError and propagate unrelated database errors.
  test("recordAcceptedTaskCreate and recordAcceptedTaskBatchCreate map SQLSTATE 23505 without SQLite text and propagate unrelated errors", async () => {
    const tasksRepo = getStorage().repos.tasks;
    const claim = { principal: "operator", key: "k-23505", fingerprint: "fp-1" };

    for (const shape of [
      Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }),
      Object.assign(new Error("duplicate key value violates unique constraint"), {
        sqlstate: "23505",
      }),
      Object.assign(new Error("duplicate key value violates unique constraint"), {
        errno: "23505",
      }),
    ]) {
      const singleSpy = spyOn(tasksRepo, "insertTaskIdempotencyKey").mockRejectedValueOnce(shape);
      try {
        await expect(recordAcceptedTaskCreate(claim, crypto.randomUUID())).rejects.toBeInstanceOf(
          IdempotencyKeyTakenError,
        );
      } finally {
        singleSpy.mockRestore();
      }

      const batchSpy = spyOn(tasksRepo, "insertTaskBatchIdempotencyKey").mockRejectedValueOnce(
        shape,
      );
      try {
        await expect(
          recordAcceptedTaskBatchCreate(claim, [{ taskId: crypto.randomUUID() }]),
        ).rejects.toBeInstanceOf(IdempotencyKeyTakenError);
      } finally {
        batchSpy.mockRestore();
      }
    }

    const unrelated = Object.assign(new Error("invalid input syntax for type uuid"), {
      code: "22P02",
    });
    const singleOtherSpy = spyOn(tasksRepo, "insertTaskIdempotencyKey").mockRejectedValueOnce(
      unrelated,
    );
    try {
      await expect(recordAcceptedTaskCreate(claim, crypto.randomUUID())).rejects.toThrow(
        "invalid input syntax for type uuid",
      );
    } finally {
      singleOtherSpy.mockRestore();
    }

    const batchOtherSpy = spyOn(tasksRepo, "insertTaskBatchIdempotencyKey").mockRejectedValueOnce(
      unrelated,
    );
    try {
      await expect(
        recordAcceptedTaskBatchCreate(claim, [{ taskId: crypto.randomUUID() }]),
      ).rejects.toThrow("invalid input syntax for type uuid");
    } finally {
      batchOtherSpy.mockRestore();
    }
  });

  // B5 (410 branch): Deleting only the 2nd task of a 2-task batch returns 410 on replay
  // with no partial task list and zero new rows created.
  test("replaying an idempotent batch after the second task is deleted returns 410 with no partial list or new rows", async () => {
    const key = "batch-delete-second";
    const body = {
      tasks: [
        { key: "first", task: "Delete-2nd test first task" },
        { key: "second", task: "Delete-2nd test second task", dependsOn: [{ key: "first" }] },
      ],
    };

    const created = await postBatch(body, { "idempotency-key": key });
    expect(created.status).toBe(201);
    const createdTasks = created.body.tasks as Array<{ id: string }>;
    expect(createdTasks).toHaveLength(2);
    const secondId = createdTasks[1]!.id;

    await getDbClient().run("DELETE FROM agent_tasks WHERE id = ?", [secondId]);

    const replayed = await postBatch(body, { "idempotency-key": key });
    expect(replayed.status).toBe(410);
    expect(replayed.body.tasks).toBeUndefined();
    expect(replayed.headers["idempotent-replayed"]).toBeUndefined();

    const row = await getDbClient().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM agent_tasks WHERE task LIKE 'Delete-2nd test%'",
    );
    expect(row?.n).toBe(1);
  });

  // B3: A task superseded >24h ago cannot be depended on in a batch plan.
  test("rejects a superseded prerequisite older than 24 hours", async () => {
    const oldSuperseded = await createTaskExtended("superseded prereq", {
      source: "api",
      followUpConfig: { disabled: true },
    });
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    await getDbClient().run(
      "UPDATE agent_tasks SET status = 'superseded', finishedAt = ?, lastUpdatedAt = ? WHERE id = ?",
      [twoDaysAgo, twoDaysAgo, oldSuperseded.id],
    );

    const res = await postBatch({
      tasks: [
        {
          key: "after-superseded",
          task: "Depends on old superseded task",
          dependsOn: [oldSuperseded.id],
        },
      ],
    });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain("superseded");

    const row = await getDbClient().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM agent_tasks WHERE task = 'Depends on old superseded task'",
    );
    expect(row?.n).toBe(0);
  });

  // B2: Hook-final external dependencies from pre.task.create are validated and combined
  // with resolved sibling { key } references instead of being overwritten by original input.
  test("preserves hook-added external dependencies alongside sibling refs and rejects invalid hook-added deps", async () => {
    const originalDep = await createTaskExtended("original external dep", {
      source: "api",
      followUpConfig: { disabled: true },
    });
    const hookAddedDep = await createTaskExtended("hook added external dep", {
      source: "api",
      followUpConfig: { disabled: true },
    });
    const failedDep = await createTaskExtended("failed hook dep", {
      source: "api",
      followUpConfig: { disabled: true },
    });
    await getDbClient().run("UPDATE agent_tasks SET status = 'failed' WHERE id = ?", [
      failedDep.id,
    ]);

    const rawItems = [
      { key: "root", task: "root step" },
      {
        key: "child",
        task: "child step",
        dependsOn: [originalDep.id, { key: "root" }] as const,
      },
    ];
    const dag = validateAndOrderTaskPlan(rawItems);
    expect(dag.ok).toBe(true);
    if (!dag.ok) return;

    // Simulate pre.task.create appending hookAddedDep to item 1's options.dependsOn.
    const preparedValid = [
      {
        index: 0,
        key: "root",
        description: "root step",
        options: { source: "api" as const, dependsOn: [] },
        dependsOn: [],
      },
      {
        index: 1,
        key: "child",
        description: "child step",
        options: { source: "api" as const, dependsOn: [originalDep.id, hookAddedDep.id] },
        dependsOn: [originalDep.id, { key: "root" }] as const,
      },
    ];
    const finalized = await finalizePreparedBatchDependencies(preparedValid, dag.plan);
    expect(finalized.ok).toBe(true);
    if (!finalized.ok) return;
    expect(finalized.plan.externalDepIds).toContain(hookAddedDep.id);

    const executed = await executeAtomicBatchPlan({
      preparedByIndex: preparedValid,
      plan: finalized.plan,
    });
    const rootId = executed.keyMap.root!;
    expect(executed.tasks[1]!.dependsOn).toEqual([originalDep.id, hookAddedDep.id, rootId]);

    // If a hook appends a failed external dep, finalizePreparedBatchDependencies rejects it.
    const preparedBadHook = [
      preparedValid[0]!,
      {
        ...preparedValid[1]!,
        options: { source: "api" as const, dependsOn: [originalDep.id, failedDep.id] },
      },
    ];
    const rejected = await finalizePreparedBatchDependencies(preparedBadHook, dag.plan);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.status).toBe(400);
      expect(rejected.message).toContain("failed");
    }
  });

  // B7: Validating and executing a batch with many unique external deps uses batched
  // findTaskStatusesByIds reads instead of one findTaskById per dependency.
  test("batches external dependency status lookups before and inside the write transaction", async () => {
    const extIds: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const t = await createTaskExtended(`ext dep ${i}`, {
        source: "api",
        followUpConfig: { disabled: true },
      });
      extIds.push(t.id);
    }

    // Drain any deferred afterCommit hooks from setup before spying on repository calls.
    await Bun.sleep(25);

    const tasksRepo = getStorage().repos.tasks;
    const findByIdSpy = spyOn(tasksRepo, "findTaskById");
    const batchStatusSpy = spyOn(tasksRepo, "findTaskStatusesByIds");
    try {
      const extCheck = await validateExternalDependencies(extIds);
      expect(extCheck.ok).toBe(true);
      expect(findByIdSpy).not.toHaveBeenCalled();
      expect(batchStatusSpy).toHaveBeenCalledTimes(1);

      const dag = validateAndOrderTaskPlan([{ key: "fan-in", task: "fan in", dependsOn: extIds }]);
      expect(dag.ok).toBe(true);
      if (!dag.ok) return;

      batchStatusSpy.mockClear();
      findByIdSpy.mockClear();

      const executed = await executeAtomicBatchPlan({
        preparedByIndex: [
          {
            index: 0,
            key: "fan-in",
            description: "fan in",
            options: { source: "api", dependsOn: extIds, followUpConfig: { disabled: true } },
            dependsOn: extIds,
          },
        ],
        plan: dag.plan,
      });
      expect(executed.tasks).toHaveLength(1);
      expect(batchStatusSpy).toHaveBeenCalledTimes(1);
      const depFindByIdCalls = findByIdSpy.mock.calls.filter(([id]) => extIds.includes(id));
      expect(depFindByIdCalls).toHaveLength(0);
    } finally {
      findByIdSpy.mockRestore();
      batchStatusSpy.mockRestore();
    }
  });

  // B6: With 27 high-priority blocked children ahead of 1 ready low-priority root,
  // both pool poll (scanCap 25) and heartbeat getUnassignedPoolTasks(1) select the ready root.
  test("pool polling and heartbeat unassigned reads filter dependency readiness in SQL before LIMIT", async () => {
    const workerId = crypto.randomUUID();
    await createAgent({ id: workerId, name: "Pool worker", isLead: false, status: "idle" });

    const root = await createTaskExtended("ready low priority root", {
      source: "api",
      priority: 10,
      followUpConfig: { disabled: true },
    });
    for (let i = 0; i < 27; i += 1) {
      await createTaskExtended(`blocked child ${i}`, {
        source: "api",
        priority: 100,
        dependsOn: [root.id],
        followUpConfig: { disabled: true },
      });
    }

    const pollIds = await getUnassignedTaskIdsForAgent(workerId, 1, undefined, { scanCap: 25 });
    expect(pollIds).toEqual([root.id]);

    const heartbeatPool = await getUnassignedPoolTasks(1);
    expect(heartbeatPool.map((t) => t.id)).toEqual([root.id]);
  });
});
