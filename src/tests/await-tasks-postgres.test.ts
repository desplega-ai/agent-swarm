import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createTaskExtended, failTask, getTaskById, startTask } from "../be/db";
import { closeDatabase, startPostgres } from "../be/db/runtime";
import { reopenTask } from "../be/db/tasks/reopen";
import { getStorage } from "../be/storage";
import { stopDeferredTaskWaits } from "../scheduler/deferred-task-waits";
import { awaitTasks } from "../tools/await-tasks";
import type { RequestInfo } from "../tools/utils";

// Real PostgreSQL proof for await-tasks B8: a member reopened from another
// connection while the deferral transaction is open must not commit before it
// against a stale SERIALIZABLE snapshot. Runs in `bun run test:storage:postgres`.
const adminUrl = process.env.STORAGE_TEST_POSTGRES_URL;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Resolves once a statement in `dbName` waits on a row lock; rejects after `timeoutMs`. */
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

function info(agentId: string, sourceTaskId: string): RequestInfo {
  return {
    sessionId: crypto.randomUUID(),
    agentId,
    runtimeInstanceId: undefined,
    sourceTaskId,
    auditSourceTaskId: sourceTaskId,
    contextKey: undefined,
    callOrigin: "mcp",
  };
}

describe.skipIf(!adminUrl)("await-tasks deferral vs a member reopen on Postgres (B8)", () => {
  const name = `st_await_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const saved = {
    DATABASE_URL: process.env.DATABASE_URL,
    SWARM_DATA_DIR: process.env.SWARM_DATA_DIR,
  };
  let dataDir = "";
  let leadId = "";
  let workerId = "";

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
    dataDir = mkdtempSync(join(tmpdir(), "await-pg-"));
    process.env.DATABASE_URL = url.toString();
    process.env.SWARM_DATA_DIR = dataDir;
    await startPostgres();
    leadId = (
      await createAgent({ name: "Await pg lead", isLead: true, status: "busy", maxTasks: 50 })
    ).id;
    workerId = (await createAgent({ name: "Await pg worker", status: "busy", maxTasks: 50 })).id;
  }, 60_000);

  afterAll(async () => {
    stopDeferredTaskWaits();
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

  async function activeTask(agentId: string) {
    const task = await createTaskExtended("work in progress", {
      agentId,
      followUpConfig: { disabled: true },
    });
    await startTask(task.id);
    return task;
  }

  test("a reopen of a settled member during the deferral waits for its COMMIT", async () => {
    const caller = await activeTask(leadId);
    const first = await activeTask(workerId);
    const second = await activeTask(workerId);
    await failTask(first.id, "first attempt");

    // Pause inside the deferral transaction, after its member reads.
    const paused = gate();
    const resume = gate();
    const repo = getStorage().repos.tasks;
    const real = repo.findPendingTaskWaitWatching.bind(repo);
    let ran = false;
    repo.findPendingTaskWaitWatching = async (...args) => {
      if (!ran) {
        ran = true;
        paused.release();
        await resume.promise;
      }
      return real(...args);
    };

    let order: string;
    let outcome: Awaited<ReturnType<typeof awaitTasks>>;
    let reopened: Awaited<ReturnType<typeof reopenTask>>;
    try {
      const awaiting = awaitTasks(
        { taskIds: [first.id, second.id], waitSeconds: 0 },
        info(leadId, caller.id),
      );
      await paused.promise;
      // The test body runs outside the transaction's async context: another connection.
      const reopening = reopenTask(first.id);
      order = await Promise.race([
        reopening.then(() => "reopen committed during the deferral"),
        waitForLockWait(name).then(() => "reopen waited on the member lock"),
      ]);
      resume.release();
      [outcome, reopened] = await Promise.all([awaiting, reopening]);
    } finally {
      resume.release();
      repo.findPendingTaskWaitWatching = real;
    }

    expect(order).toBe("reopen waited on the member lock");
    expect(outcome.data?.deferred).toBe(true);
    expect(reopened.ok).toBe(true);
    // The wait formed while A was settled, and A's reopen is ordered after it.
    const members = await repo.listDeferredWaitMembers(String(outcome.data?.scheduleId), "");
    expect(members.map((m) => m.taskId)).toEqual([second.id]);
    expect((await getTaskById(first.id))?.status).not.toBe("failed");
  });
});
