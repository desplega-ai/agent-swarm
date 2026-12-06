import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { closeDb, createAgent, createTaskExtended, getTaskById, initDb } from "../be/db";
import { closeDatabase, startPostgres } from "../be/db/runtime";
import {
  MAX_DEPENDENCY_GRAPH_DEPTH,
  MAX_TASK_DEPENDS_ON,
  validateTaskDependencies,
} from "../be/db/tasks/dependencies";
import { getStorage } from "../be/storage";
import { handleTasks } from "../http/tasks";
import { cancelTaskHandler } from "../tools/cancel-task";

// Real PostgreSQL handler-level concurrency proof for B1:
// unkeyed POST /api/tasks (handleTasks -> createTaskExtended with readCommitted: true)
// racing against MCP cancel-task (cancelTaskHandler). Runs in `bun run test:storage:postgres`.
const adminUrl = process.env.STORAGE_TEST_POSTGRES_URL;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

type TestResponse = { status: number; body: Record<string, unknown> };

async function postTaskUnkeyed(body: Record<string, unknown>): Promise<TestResponse> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
  req.method = "POST";
  req.url = "/api/tasks";
  req.headers = { "content-type": "application/json" };
  let status = 200;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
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

  expect(await handleTasks(req, res, ["api", "tasks"], new URLSearchParams(), undefined)).toBe(
    true,
  );
  return { status, body: JSON.parse(text) as Record<string, unknown> };
}

async function waitForLockWait(dbName: string, timeoutMs = 5_000): Promise<void> {
  const probe = new Bun.SQL(adminUrl!);
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const rows = (await probe.unsafe(
        "SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE datname = $1 AND state = 'active' AND wait_event_type = 'Lock'",
        [dbName],
      )) as Array<{ cnt: number }>;
      if ((rows[0]?.cnt ?? 0) > 0) return;
      await Bun.sleep(15);
    }
    throw new Error(`Timed out waiting for a PostgreSQL Lock wait in database ${dbName}`);
  } finally {
    await probe.close();
  }
}

describe("validateTaskDependencies deduplication and graph bounds", () => {
  beforeEach(() => {
    initDb(":memory:");
  });

  afterEach(() => {
    closeDb();
  });

  test("caps unique prerequisites after deduplication rather than raw input length", async () => {
    const dep = await createTaskExtended("single valid dep", {
      source: "api",
      followUpConfig: { disabled: true },
    });
    const repeated = Array.from({ length: MAX_TASK_DEPENDS_ON + 5 }, () => dep.id);
    const validated = await validateTaskDependencies(crypto.randomUUID(), repeated);
    expect(validated).toEqual([dep.id]);

    const tooManyUnique = Array.from({ length: MAX_TASK_DEPENDS_ON + 1 }, () =>
      crypto.randomUUID(),
    );
    await expect(validateTaskDependencies(crypto.randomUUID(), tooManyUnique)).rejects.toThrow(
      `more than ${MAX_TASK_DEPENDS_ON}`,
    );
  });

  test("bounds transitive dependency walk with batched reads and zero findTaskById queries", async () => {
    let prev = (
      await createTaskExtended("chain root", {
        source: "api",
        followUpConfig: { disabled: true },
      })
    ).id;
    for (let i = 1; i <= MAX_DEPENDENCY_GRAPH_DEPTH; i += 1) {
      prev = (
        await createTaskExtended(`chain hop ${i}`, {
          source: "api",
          dependsOn: [prev],
          followUpConfig: { disabled: true },
        })
      ).id;
    }

    // Drain deferred afterCommit hooks from the setup loop before spying on repo reads.
    await Bun.sleep(25);

    const tasksRepo = getStorage().repos.tasks;
    const findByIdSpy = spyOn(tasksRepo, "findTaskById");
    const findDepsSpy = spyOn(tasksRepo, "findTaskDependenciesByIds");
    try {
      await expect(validateTaskDependencies(crypto.randomUUID(), [prev])).rejects.toThrow(
        `maximum depth of ${MAX_DEPENDENCY_GRAPH_DEPTH}`,
      );

      expect(findByIdSpy).not.toHaveBeenCalled();
      expect(findDepsSpy.mock.calls.length).toBeLessThanOrEqual(MAX_DEPENDENCY_GRAPH_DEPTH);

      await expect(
        createTaskExtended("chain hop over cap", {
          source: "api",
          dependsOn: [prev],
          followUpConfig: { disabled: true },
        }),
      ).rejects.toThrow(`maximum depth of ${MAX_DEPENDENCY_GRAPH_DEPTH}`);
    } finally {
      findByIdSpy.mockRestore();
      findDepsSpy.mockRestore();
    }
  });
});

describe.skipIf(!adminUrl)("task dependency create vs cancel on Postgres", () => {
  const name = `st_deps_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const saved = {
    DATABASE_URL: process.env.DATABASE_URL,
    SWARM_DATA_DIR: process.env.SWARM_DATA_DIR,
  };
  let dataDir = "";
  let leadId = "";

  beforeAll(async () => {
    const admin = new Bun.SQL(adminUrl!);
    try {
      await admin.unsafe(
        `CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
      );
    } finally {
      await admin.close();
    }
    const url = new URL(adminUrl!);
    url.pathname = `/${name}`;
    dataDir = mkdtempSync(join(tmpdir(), "deps-pg-"));
    process.env.DATABASE_URL = url.toString();
    process.env.SWARM_DATA_DIR = dataDir;
    await startPostgres();
    leadId = crypto.randomUUID();
    await createAgent({ id: leadId, name: "Deps pg lead", isLead: true, status: "idle" });
  }, 60_000);

  afterAll(async () => {
    await closeDatabase();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dataDir, { recursive: true, force: true });
    const admin = new Bun.SQL(adminUrl!);
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await admin.close();
    }
  });

  test("unkeyed POST /api/tasks paused before INSERT while MCP cancel-task waits on lock still cascades the child", async () => {
    const prereq = await createTaskExtended("prerequisite task", {
      source: "api",
      followUpConfig: { disabled: true },
    });

    const insertReached = gate();
    const resumeInsert = gate();
    const tasksRepo = getStorage().repos.tasks;
    const origInsert = tasksRepo.insertTask.bind(tasksRepo);
    let pausedOnce = false;
    const insertSpy = spyOn(tasksRepo, "insertTask").mockImplementation(async (input) => {
      if (!pausedOnce && input.dependsOn.includes(prereq.id)) {
        pausedOnce = true;
        insertReached.release();
        await resumeInsert.promise;
      }
      return origInsert(input);
    });

    let createResult: TestResponse;
    let cancelResult: Awaited<ReturnType<typeof cancelTaskHandler>>;
    try {
      const createPromise = postTaskUnkeyed({
        task: "dependent child created during cancel",
        dependsOn: [prereq.id],
      });
      await insertReached.promise;

      const cancelPromise = cancelTaskHandler(
        { kind: "owner", agentId: leadId },
        { taskId: prereq.id, reason: "concurrent cancel while child pauses before insert" },
      );

      // Wait until cancel-task's UPDATE on prereq is genuinely blocked on Postgres's row lock,
      // meaning its SERIALIZABLE snapshot was already taken before the child committed.
      await waitForLockWait(name);
      resumeInsert.release();

      [createResult, cancelResult] = await Promise.all([createPromise, cancelPromise]);
    } finally {
      resumeInsert.release();
      insertSpy.mockRestore();
    }

    expect(createResult.status).toBe(201);
    expect(cancelResult.ok).toBe(true);

    const createdId = String(createResult.body.id);
    const finalPrereq = await getTaskById(prereq.id);
    const finalChild = await getTaskById(createdId);
    expect(finalPrereq?.status).toBe("cancelled");
    expect(finalChild?.status).toBe("failed");
    expect(finalChild?.statusKind).toBe("cascade");
  });

  test("MCP cancel-task committing first rejects racing unkeyed POST /api/tasks with 400 and leaves no orphan child", async () => {
    const prereq = await createTaskExtended("prerequisite cancelled first", {
      source: "api",
      followUpConfig: { disabled: true },
    });

    const cascadeReached = gate();
    const resumeCancel = gate();
    const tasksRepo = getStorage().repos.tasks;
    const origListDeps = tasksRepo.listDependentTasks.bind(tasksRepo);
    let pausedOnce = false;
    const listDepsSpy = spyOn(tasksRepo, "listDependentTasks").mockImplementation(
      async (parentId) => {
        if (!pausedOnce && parentId === prereq.id) {
          pausedOnce = true;
          cascadeReached.release();
          await resumeCancel.promise;
        }
        return origListDeps(parentId);
      },
    );

    let cancelResult: Awaited<ReturnType<typeof cancelTaskHandler>>;
    let createResult: TestResponse;
    try {
      const cancelPromise = cancelTaskHandler(
        { kind: "owner", agentId: leadId },
        { taskId: prereq.id, reason: "cancel commits first" },
      );
      await cascadeReached.promise;

      const createPromise = postTaskUnkeyed({
        task: "dependent child racing against committing cancel",
        dependsOn: [prereq.id],
      });

      // Wait until validateTaskDependencies's SELECT ... FOR UPDATE is blocked on cancel's row lock.
      await waitForLockWait(name);
      resumeCancel.release();

      [cancelResult, createResult] = await Promise.all([cancelPromise, createPromise]);
    } finally {
      resumeCancel.release();
      listDepsSpy.mockRestore();
    }

    expect(cancelResult.ok).toBe(true);
    expect(createResult.status).toBe(400);
    expect(String(createResult.body.error)).toContain("cancelled");

    const finalPrereq = await getTaskById(prereq.id);
    expect(finalPrereq?.status).toBe("cancelled");
    const dependents = await getStorage().repos.tasks.listDependentTasks(prereq.id);
    expect(dependents).toHaveLength(0);
  });
});
