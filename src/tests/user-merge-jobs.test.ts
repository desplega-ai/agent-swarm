/**
 * Background user merges (src/be/user-merge-jobs.ts) and the 202 contract of
 * POST /api/users/:id/merge.
 *
 * The HTTP harness mirrors http-users.test.ts: a node http.Server running
 * `handleCore → handleUsers`, so the bearer gate, the operator actor and the
 * route() matching are the production ones.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createConnectorCode } from "../be/connector-codes";
import {
  closeDb,
  createMcpServer,
  createScheduledTask,
  createTaskExtended,
  createUser,
  createWorkflow,
  createWorkflowRun,
  deleteUser,
  getBudget,
  getDbClient,
  getScheduledTaskById,
  getTaskById,
  getUserById,
  getWorkflowRun,
  initDb,
  updateUser,
  updateWorkflowRun,
  upsertBudget,
} from "../be/db";
import { drainHumanFreeReclassifyQueue } from "../be/db/tasks/human-free";
import {
  getMcpOAuthToken,
  insertMcpOAuthPending,
  upsertMcpOAuthToken,
} from "../be/db-queries/mcp-oauth";
import {
  getAuthorizationById,
  getOAuthApp,
  upsertAuthorization,
  upsertOAuthApp,
} from "../be/db-queries/oauth";
import {
  assertNotLastAdmin,
  ensureRbacSeedsSynced,
  LastAdminError,
  setUserRoles,
} from "../be/rbac-roles";
import { listActiveSessionShares, sessionAccess, setSessionShares } from "../be/session-shares";
import { getStorage } from "../be/storage";
import {
  clearUserMergeRetryTimersForTests,
  createUserDeleteJob,
  createUserMergeJob,
  getUserMergeJob,
  pauseUserMergeRunnerForTests,
  resumeUserMergeJobs,
  runUserMergeJobs,
  USER_MERGE_MAX_ATTEMPTS,
} from "../be/user-merge-jobs";
import {
  findUserByEmail,
  findUserByExternalId,
  findUsersByName,
  fingerprintApiKey,
  linkIdentity,
  mintToken,
  UserDeletingError,
} from "../be/users";
import { handleCore } from "../http/core";
import { handleUserRoles } from "../http/user-roles";
import { handleUsers } from "../http/users";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { expectFlagsMatchLegacy, legacyHumanFreeIds, storedFlags } from "./human-free-oracle";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = `./test-user-merge-jobs-${crypto.randomUUID()}.sqlite`;
const API_KEY = "example-test-merge-jobs-key";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function createTestServer(apiKey: string): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    const handled = await handleCore(req, res, myAgentId, apiKey);
    if (handled) return;
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const ok =
      (await handleUserRoles(req, res, pathSegments, queryParams)) ||
      (await handleUsers(req, res, pathSegments, queryParams));
    if (!ok) {
      res.writeHead(404);
      res.end("Not Found");
    }
  });
}

let server: Server;
let port: number;
const ORIGINAL_API_KEY = process.env.AGENT_SWARM_API_KEY;
const OPERATOR = { kind: "operator" as const, id: fingerprintApiKey(API_KEY) };

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  server = createTestServer(API_KEY);
  port = await listenOnFreePort(server);
});

afterAll(async () => {
  pauseUserMergeRunnerForTests(false);
  clearUserMergeRetryTimersForTests();
  await runUserMergeJobs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
  if (ORIGINAL_API_KEY === undefined) {
    delete process.env.AGENT_SWARM_API_KEY;
  } else {
    process.env.AGENT_SWARM_API_KEY = ORIGINAL_API_KEY;
  }
});

beforeEach(async () => {
  pauseUserMergeRunnerForTests(false);
  clearUserMergeRetryTimersForTests();
  await runUserMergeJobs();
  const client = getDbClient();
  for (const table of [
    "user_merge_jobs",
    "user_identity_events",
    "user_external_ids",
    "user_tokens",
    "human_free_reclassify_queue",
    "agent_tasks",
    "workflow_run_steps",
    "workflow_runs",
    "workflows",
    "scheduled_tasks",
    "kv_entries",
    "budgets",
    "users",
  ]) {
    await client.run(`DELETE FROM ${table}`);
  }
});

function authedFetch(path: string, init: RequestInit = {}, bearer = API_KEY): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${bearer}`,
    "Content-Type": "application/json",
    ...((init.headers as Record<string, string>) ?? {}),
  };
  return fetch(`http://localhost:${port}${path}`, { ...init, headers });
}

type JobBody = {
  job: {
    id: string;
    status: string;
    sourceUserId: string;
    targetUserId: string | null;
    progress: Record<string, number>;
    error: string | null;
    attempts: number;
  };
};

/** Poll until the job leaves the pending and running states, or give up after `ms`. */
async function waitForJobToSettle(jobId: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const job = await getUserMergeJob(jobId);
    if (job && job.status !== "pending" && job.status !== "running") return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return getUserMergeJob(jobId);
}

async function mergeViaRoute(targetId: string, sourceId: string): Promise<Response> {
  return authedFetch(`/api/users/${targetId}/merge`, {
    method: "POST",
    body: JSON.stringify({ sourceUserId: sourceId }),
  });
}

/** `count` kv rows attributed to `userId` (kv_entries is WITHOUT ROWID, so it exercises the PK batch key). */
async function seedKvRows(userId: string, count: number): Promise<void> {
  const client = getDbClient();
  for (let i = 0; i < count; i++) {
    await client.run(
      `INSERT INTO kv_entries (namespace, key, value, value_type, created_at, updated_at, created_by, updated_by)
       VALUES ('merge-test', ?, '1', 'integer', 0, 0, ?, ?)`,
      [`k${i}`, userId, userId],
    );
  }
}

async function countKvRowsOwnedBy(userId: string): Promise<number> {
  const row = await getDbClient().get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM kv_entries WHERE created_by = ? OR updated_by = ?",
    [userId, userId],
  );
  return row?.n ?? 0;
}

async function seedRequestedRuns(userId: string, count: number): Promise<string[]> {
  const workflow = await createWorkflow({
    name: `merge-jobs-${crypto.randomUUID()}`,
    definition: { nodes: [] },
  });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const runId = crypto.randomUUID();
    await createWorkflowRun({
      id: runId,
      workflowId: workflow.id,
      triggerType: "manual",
      createdBy: userId,
    });
    await updateWorkflowRun(runId, {
      status: "running",
      context: { swarm: { requestedByUserId: userId }, input: { i } },
    });
    ids.push(runId);
  }
  return ids;
}

describe("runUserMergeJobs", () => {
  test("completes the job, moves every reference and deletes the source", async () => {
    const target = await createUser({ name: "Target", email: "target@x.com" });
    const source = await createUser({ name: "Source", email: "source@x.com" });
    const runIds = await seedRequestedRuns(source.id, 3);
    await seedKvRows(source.id, 4);
    const schedule = await createScheduledTask({
      name: `merge-jobs-schedule-${crypto.randomUUID()}`,
      intervalMs: 60_000,
      taskTemplate: "Run it",
      createdBy: source.id,
    });

    const job = await createUserMergeJob({ sourceUserId: source.id, targetUserId: target.id });
    expect(job.status).toBe("pending");
    await runUserMergeJobs({ pace: false });

    const done = await getUserMergeJob(job.id);
    expect(done?.status).toBe("done");
    expect(done?.error).toBeNull();
    expect(done?.phase).toBe("delete-user");
    expect(done?.startedAt).not.toBeNull();
    expect(done?.finishedAt).not.toBeNull();
    expect(done?.progress["workflow-context"]).toBe(3);
    expect(done?.progress["workflow_runs.created_by"]).toBe(3);
    expect(done?.progress["kv_entries.created_by"]).toBe(4);
    expect(done?.progress["kv_entries.updated_by"]).toBe(4);
    expect(done?.progress["scheduled_tasks.created_by"]).toBe(1);
    expect(done?.progress["delete-user"]).toBe(1);
    // Columns with no rows for the source are not listed.
    expect(done?.progress["agents.created_by"]).toBeUndefined();

    expect(await getUserById(source.id)).toBeNull();
    expect(await countKvRowsOwnedBy(source.id)).toBe(0);
    expect(await countKvRowsOwnedBy(target.id)).toBe(4);
    for (const runId of runIds) {
      const run = await getWorkflowRun(runId);
      expect(run?.createdBy).toBe(target.id);
      expect(
        (run?.context as { swarm: { requestedByUserId: string } }).swarm.requestedByUserId,
      ).toBe(target.id);
    }
    expect((await getScheduledTaskById(schedule.id))?.createdBy).toBe(target.id);
  });

  test("respects the batch size and commits one batch per transaction", async () => {
    const target = await createUser({ name: "BatchTarget" });
    const source = await createUser({ name: "BatchSource" });
    await seedKvRows(source.id, 7);
    await seedRequestedRuns(source.id, 5);

    const batches: Array<{ phase: string; changes: number }> = [];
    const job = await createUserMergeJob({ sourceUserId: source.id, targetUserId: target.id });
    await runUserMergeJobs({
      batchSize: 3,
      pace: false,
      afterBatch: ({ phase, changes }) => {
        batches.push({ phase, changes });
      },
    });

    expect((await getUserMergeJob(job.id))?.status).toBe("done");
    const sizes = (phase: string) => batches.filter((b) => b.phase === phase).map((b) => b.changes);
    expect(sizes("workflow-context")).toEqual([3, 2]);
    expect(sizes("kv_entries.created_by")).toEqual([3, 3, 1]);
    expect(sizes("kv_entries.updated_by")).toEqual([3, 3, 1]);
    expect(sizes("workflow_runs.created_by")).toEqual([3, 2]);
    expect(batches.every((b) => b.changes <= 3)).toBe(true);
  });

  test("a job interrupted mid-way waits for a retry and finishes on resume", async () => {
    const target = await createUser({ name: "ResumeTarget" });
    const source = await createUser({ name: "ResumeSource" });
    await seedKvRows(source.id, 10);
    const runIds = await seedRequestedRuns(source.id, 4);

    const committed: Array<{ phase: string; changes: number }> = [];
    const job = await createUserMergeJob({ sourceUserId: source.id, targetUserId: target.id });
    await runUserMergeJobs({
      batchSize: 2,
      pace: false,
      retryDelayMs: () => 60_000,
      afterBatch: (info) => {
        committed.push(info);
        if (committed.length === 3) throw new Error("simulated crash after batch 3");
      },
    });

    // The failed attempt goes back to pending with a backoff, not to failed.
    const failed = await getUserMergeJob(job.id);
    expect(failed?.status).toBe("pending");
    expect(failed?.attempts).toBe(1);
    expect(failed?.nextAttemptAt).not.toBeNull();
    expect(failed?.error).toContain("simulated crash");
    // The backoff has not passed: a plain drain leaves it alone.
    await runUserMergeJobs({ pace: false });
    expect((await getUserMergeJob(job.id))?.status).toBe("pending");
    clearUserMergeRetryTimersForTests();
    // The three committed batches stay: the 2 + 2 context runs, then the
    // first 2 rows of whichever discovered column comes first.
    expect(committed.slice(0, 2)).toEqual([
      { jobId: job.id, phase: "workflow-context", changes: 2 },
      { jobId: job.id, phase: "workflow-context", changes: 2 },
    ]);
    const third = committed[2];
    expect(third.phase).not.toBe("workflow-context");
    expect(third.changes).toBe(2);
    expect(failed?.progress["workflow-context"]).toBe(4);
    expect(failed?.progress[third.phase]).toBe(2);
    expect(await getUserById(source.id)).not.toBeNull();

    // A restart re-queues it and the remaining rows move; nothing is counted twice.
    const resumed: Array<{ phase: string; changes: number }> = [];
    await resumeUserMergeJobs({
      batchSize: 2,
      pace: false,
      afterBatch: (info) => {
        resumed.push(info);
      },
    });
    const done = await getUserMergeJob(job.id);
    expect(done?.status).toBe("done");
    expect(done?.error).toBeNull();
    expect(done?.attempts).toBe(2);
    expect(done?.nextAttemptAt).toBeNull();
    expect(done?.progress["workflow-context"]).toBe(4);
    expect(done?.progress["kv_entries.created_by"]).toBe(10);
    expect(done?.progress["kv_entries.updated_by"]).toBe(10);
    expect(resumed.filter((b) => b.phase === "workflow-context")).toEqual([]);
    // The interrupted column continues after its committed rows.
    const thirdTotal = resumed
      .filter((b) => b.phase === third.phase)
      .reduce((sum, b) => sum + b.changes, 0);
    expect(thirdTotal + 2).toBe(done?.progress[third.phase]);
    expect(
      resumed.filter((b) => b.phase === "kv_entries.updated_by").map((b) => b.changes),
    ).toEqual([2, 2, 2, 2, 2]);
    expect(await getUserById(source.id)).toBeNull();
    expect(await countKvRowsOwnedBy(target.id)).toBe(10);
    for (const runId of runIds) {
      expect((await getWorkflowRun(runId))?.createdBy).toBe(target.id);
    }
  });

  test("a job whose source is already gone completes without changes", async () => {
    const target = await createUser({ name: "GoneTarget" });
    const job = await createUserMergeJob({ sourceUserId: "no-such-user", targetUserId: target.id });
    await runUserMergeJobs({ pace: false });
    const done = await getUserMergeJob(job.id);
    expect(done?.status).toBe("done");
    expect(done?.progress["delete-user"]).toBe(0);
  });

  test("a job whose target is gone fails for good and is not re-queued on boot", async () => {
    const source = await createUser({ name: "OrphanSource" });
    const job = await createUserMergeJob({ sourceUserId: source.id, targetUserId: "no-such-user" });
    await runUserMergeJobs({ pace: false });
    const failed = await getUserMergeJob(job.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.attempts).toBe(1);
    expect(failed?.error).toBe("Target user not found");
    expect(await getUserById(source.id)).not.toBeNull();

    await resumeUserMergeJobs({ pace: false });
    const afterBoot = await getUserMergeJob(job.id);
    expect(afterBoot?.status).toBe("failed");
    expect(afterBoot?.attempts).toBe(1);
  });

  test("a job that keeps failing is marked failed after the attempt cap", async () => {
    const target = await createUser({ name: "CapTarget" });
    const source = await createUser({ name: "CapSource" });
    await seedKvRows(source.id, 3);
    // The batches are idempotent, so only the final delete can fail on every
    // attempt: block it the way a constraint would.
    await getDbClient().run(
      `CREATE TRIGGER merge_test_block_delete BEFORE DELETE ON users
       BEGIN SELECT RAISE(ABORT, 'delete blocked'); END`,
    );
    try {
      const job = await createUserMergeJob({ sourceUserId: source.id, targetUserId: target.id });
      await runUserMergeJobs({ pace: false, retryDelayMs: () => 1 });
      // The retry timers drive the later attempts.
      const settled = await waitForJobToSettle(job.id);
      expect(settled?.status).toBe("failed");
      expect(settled?.attempts).toBe(USER_MERGE_MAX_ATTEMPTS);
      expect(settled?.error).toContain("delete blocked");
      expect(settled?.phase).toBe("delete-user");
      expect(settled?.finishedAt).not.toBeNull();
      // The rows moved exactly once and the source row is still there.
      expect(settled?.progress["kv_entries.created_by"]).toBe(3);
      expect(await countKvRowsOwnedBy(target.id)).toBe(3);
      expect(await getUserById(source.id)).not.toBeNull();
    } finally {
      await getDbClient().run("DROP TRIGGER IF EXISTS merge_test_block_delete");
    }
  });

  test("rows written while the job runs are swept before the source is deleted", async () => {
    const target = await createUser({ name: "SweepTarget" });
    const source = await createUser({ name: "SweepSource" });
    await seedKvRows(source.id, 7);
    const batchSize = 3;

    // A writer that still holds the source id in memory (a running workflow,
    // an agent task) inserts after the kv updated_by pass ends: one more kv
    // row (both audit columns) and one more requested workflow run.
    let lateWrite = false;
    const job = await createUserMergeJob({ sourceUserId: source.id, targetUserId: target.id });
    await runUserMergeJobs({
      batchSize,
      pace: false,
      afterBatch: async ({ phase, changes }) => {
        if (phase !== "kv_entries.updated_by" || changes >= batchSize || lateWrite) return;
        lateWrite = true;
        await getDbClient().run(
          `INSERT INTO kv_entries (namespace, key, value, value_type, created_at, updated_at, created_by, updated_by)
           VALUES ('merge-test', 'late', '1', 'integer', 0, 0, ?, ?)`,
          [source.id, source.id],
        );
        await seedRequestedRuns(source.id, 1);
      },
    });

    expect(lateWrite).toBe(true);
    const done = await getUserMergeJob(job.id);
    expect(done?.status).toBe("done");
    expect(done?.error).toBeNull();
    expect(done?.progress["delete-user"]).toBe(1);
    // The pass saw 7 rows; the final sweep moved the late one.
    expect(done?.progress["kv_entries.updated_by"]).toBe(8);
    expect(done?.progress["kv_entries.created_by"]).toBe(8);
    expect(done?.progress["workflow-context"]).toBe(1);
    expect(done?.progress["workflow_runs.created_by"]).toBe(1);
    expect(await getUserById(source.id)).toBeNull();
    expect(await countKvRowsOwnedBy(source.id)).toBe(0);
    expect(await countKvRowsOwnedBy(target.id)).toBe(8);
    const lateRun = await getDbClient().get<{ created_by: string; requester: string }>(
      `SELECT created_by, json_extract(context, '$.swarm.requestedByUserId') AS requester
       FROM workflow_runs`,
    );
    expect(lateRun?.created_by).toBe(target.id);
    expect(lateRun?.requester).toBe(target.id);
  });
});

describe("POST /api/users/:id/merge", () => {
  test("returns 202 with the job, GET returns it, and the job finishes", async () => {
    const target = await createUser({ name: "RouteTarget", email: "route-target@x.com" });
    const source = await createUser({ name: "RouteSource", email: "route-source@x.com" });
    await linkIdentity(source.id, "slack", "U_ROUTE", OPERATOR);

    const r = await mergeViaRoute(target.id, source.id);
    expect(r.status).toBe(202);
    const { job } = (await r.json()) as JobBody;
    expect(job.sourceUserId).toBe(source.id);
    expect(job.targetUserId).toBe(target.id);

    const polled = await authedFetch(`/api/users/merge-jobs/${job.id}`);
    expect(polled.status).toBe(200);
    expect(((await polled.json()) as JobBody).job.id).toBe(job.id);

    await runUserMergeJobs();
    const final = await authedFetch(`/api/users/merge-jobs/${job.id}`);
    expect(((await final.json()) as JobBody).job.status).toBe("done");
    expect((await authedFetch(`/api/users/${source.id}`)).status).toBe(404);

    const list = await authedFetch("/api/users/merge-jobs");
    expect(list.status).toBe(200);
    expect(
      ((await list.json()) as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id),
    ).toContain(job.id);
    expect((await authedFetch("/api/users/merge-jobs", {}, "wrong-key")).status).toBe(401);
  });

  test("while the job is pending the source resolves to the target and cannot authenticate", async () => {
    const target = await createUser({ name: "PendingTarget", email: "pending-target@x.com" });
    const source = await createUser({
      name: "PendingSource",
      email: "pending-source@x.com",
      emailAliases: ["pending-alias@x.com"],
    });
    await linkIdentity(source.id, "slack", "U_PENDING", OPERATOR);
    const { plaintext } = await mintToken(source.id, "cli", OPERATOR);
    const before = await authedFetch("/api/whoami", {}, plaintext);
    expect(before.status).toBe(200);

    pauseUserMergeRunnerForTests(true);
    try {
      const r = await mergeViaRoute(target.id, source.id);
      expect(r.status).toBe(202);
      const { job } = (await r.json()) as JobBody;
      expect(job.status).toBe("pending");

      // The source row is still there, marked.
      const sourceNow = await getUserById(source.id);
      expect(sourceNow?.mergedIntoUserId).toBe(target.id);
      const sourceR = await authedFetch(`/api/users/${source.id}`);
      expect(sourceR.status).toBe(200);
      expect(
        ((await sourceR.json()) as { user: { mergedIntoUserId?: string } }).user.mergedIntoUserId,
      ).toBe(target.id);

      // Every identity lookup lands on the target.
      expect((await findUserByExternalId("slack", "U_PENDING"))?.id).toBe(target.id);
      expect((await findUserByEmail("pending-source@x.com"))?.id).toBe(target.id);
      expect((await findUserByEmail("pending-alias@x.com"))?.id).toBe(target.id);
      expect((await findUsersByName("PendingSource")).map((u) => u.id)).toEqual([]);

      // The source's tokens were revoked by the short phase, and a token that
      // still names the source is refused by the auth gate.
      expect((await authedFetch("/api/whoami", {}, plaintext)).status).toBe(401);
      const { plaintext: late } = await mintToken(source.id, "late", OPERATOR);
      expect((await authedFetch("/api/whoami", {}, late)).status).toBe(401);

      // A second merge touching either user is refused.
      const other = await createUser({ name: "PendingOther" });
      const again = await mergeViaRoute(other.id, source.id);
      expect(again.status).toBe(409);
      expect(((await again.json()) as { error: string }).error).toBe("merge_in_progress");
      expect((await mergeViaRoute(target.id, other.id)).status).toBe(409);
    } finally {
      pauseUserMergeRunnerForTests(false);
    }

    await runUserMergeJobs({ pace: false });
    expect(await getUserById(source.id)).toBeNull();
    expect((await findUserByExternalId("slack", "U_PENDING"))?.id).toBe(target.id);
  });

  test("400 on self-merge, 404 on unknown users", async () => {
    const u = await createUser({ name: "Self" });
    expect((await mergeViaRoute(u.id, u.id)).status).toBe(400);
    expect((await mergeViaRoute(u.id, "no-such-user")).status).toBe(404);
    expect((await mergeViaRoute("no-such-user", u.id)).status).toBe(404);
    expect(
      (await getDbClient().get<{ n: number }>("SELECT COUNT(*) AS n FROM user_merge_jobs"))?.n,
    ).toBe(0);
  });

  test("409 last_admin when the source is the only admin, and nothing is queued", async () => {
    await ensureRbacSeedsSynced({ quiet: true });
    const admin = await createUser({ name: "OnlyAdmin" });
    const viewer = await createUser({ name: "Viewer" });
    await setUserRoles(admin.id, ["admin"], null);
    await setUserRoles(viewer.id, ["viewer"], null);

    const r = await mergeViaRoute(viewer.id, admin.id);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe("last_admin");
    expect((await getUserById(admin.id))?.mergedIntoUserId).toBeUndefined();
    expect(
      (await getDbClient().get<{ n: number }>("SELECT COUNT(*) AS n FROM user_merge_jobs"))?.n,
    ).toBe(0);
  });

  test("a merge source never counts as a live admin while its job is pending", async () => {
    await ensureRbacSeedsSynced({ quiet: true });
    const adminA = await createUser({ name: "AdminA" });
    const adminB = await createUser({ name: "AdminB" });
    await setUserRoles(adminA.id, ["admin"], null);
    await setUserRoles(adminB.id, ["admin"], null);

    pauseUserMergeRunnerForTests(true);
    try {
      expect((await mergeViaRoute(adminB.id, adminA.id)).status).toBe(202);
      // A is marked and cannot authenticate, so B is the only real admin.
      await expect(setUserRoles(adminB.id, ["viewer"], null)).rejects.toBeInstanceOf(
        LastAdminError,
      );
      await expect(assertNotLastAdmin(adminB.id)).rejects.toBeInstanceOf(LastAdminError);
    } finally {
      pauseUserMergeRunnerForTests(false);
    }
    await runUserMergeJobs({ pace: false });
    expect(await getUserById(adminA.id)).toBeNull();
  });

  test("repeating a merge whose job failed re-queues that job", async () => {
    const target = await createUser({ name: "RetryTarget", email: "retry-target@x.com" });
    const source = await createUser({ name: "RetrySource", email: "retry-source@x.com" });
    await seedKvRows(source.id, 2);

    pauseUserMergeRunnerForTests(true);
    const first = await mergeViaRoute(target.id, source.id);
    expect(first.status).toBe(202);
    const { job } = (await first.json()) as JobBody;
    // The runner spent its attempts (simulated): the source stays marked.
    await getDbClient().run(
      "UPDATE user_merge_jobs SET status = 'failed', error = 'disk full', attempts = ? WHERE id = ?",
      [USER_MERGE_MAX_ATTEMPTS, job.id],
    );
    expect((await getUserById(source.id))?.mergedIntoUserId).toBe(target.id);

    // The same pair answers 202 with the same job, pending again.
    const again = await mergeViaRoute(target.id, source.id);
    expect(again.status).toBe(202);
    const requeued = ((await again.json()) as JobBody).job;
    expect(requeued.id).toBe(job.id);
    expect(requeued.status).toBe("pending");
    expect(requeued.error).toBeNull();
    expect(requeued.attempts).toBe(0);
    // Only one manual_merge event: the short phase did not run twice.
    const events = await getDbClient().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM user_identity_events WHERE userId = ? AND eventType = 'manual_merge'",
      [target.id],
    );
    expect(events?.n).toBe(1);

    pauseUserMergeRunnerForTests(false);
    await runUserMergeJobs({ pace: false });
    expect((await getUserMergeJob(job.id))?.status).toBe("done");
    expect(await getUserById(source.id)).toBeNull();
    expect(await countKvRowsOwnedBy(target.id)).toBe(2);
  });

  test("a source whose target vanished can be merged into another user", async () => {
    const target = await createUser({ name: "VanishTarget", email: "vanish-target@x.com" });
    const source = await createUser({ name: "VanishSource", email: "vanish-source@x.com" });
    const other = await createUser({ name: "VanishOther", email: "vanish-other@x.com" });
    await setUserRoles(other.id, ["admin"], null);
    await seedKvRows(source.id, 2);

    pauseUserMergeRunnerForTests(true);
    const first = await mergeViaRoute(target.id, source.id);
    expect(first.status).toBe(202);
    const { job } = (await first.json()) as JobBody;
    // The target is deleted by the synchronous path before the job runs.
    expect(await deleteUser(target.id)).toBe(true);
    pauseUserMergeRunnerForTests(false);
    await runUserMergeJobs({ pace: false });
    const failed = await getUserMergeJob(job.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toBe("Target user not found");
    expect((await getUserById(source.id))?.mergedIntoUserId).toBe(target.id);

    // The same pair cannot be re-queued (the target is gone) ...
    expect((await mergeViaRoute(target.id, source.id)).status).toBe(404);
    // ... but a new target goes through the short phase and a new job.
    const moved = await mergeViaRoute(other.id, source.id);
    expect(moved.status).toBe(202);
    const next = ((await moved.json()) as JobBody).job;
    expect(next.id).not.toBe(job.id);
    expect((await getUserById(source.id))?.mergedIntoUserId).toBe(other.id);
    await runUserMergeJobs({ pace: false });
    expect((await getUserMergeJob(next.id))?.status).toBe("done");
    expect(await getUserById(source.id)).toBeNull();
    expect(await countKvRowsOwnedBy(other.id)).toBe(2);
    expect((await findUserByEmail("vanish-source@x.com"))?.id).toBe(other.id);
  });
});

describe("DELETE /api/users/:id and batched background delete jobs", () => {
  async function deleteViaRoute(userId: string, bearer = API_KEY): Promise<Response> {
    return authedFetch(`/api/users/${userId}`, { method: "DELETE" }, bearer);
  }

  test("clears retained references in batches, reclassifies human-free tasks, and deletes the user", async () => {
    const admin = await createUser({ name: "KeepAdmin", email: "keep-admin@x.com" });
    const victim = await createUser({ name: "Victim", email: "victim@x.com" });
    await setUserRoles(admin.id, ["admin"], null);
    await setUserRoles(victim.id, ["requester"], null);

    await seedKvRows(victim.id, 5);
    const runIds = await seedRequestedRuns(victim.id, 3);
    const schedule = await createScheduledTask({
      name: `delete-jobs-schedule-${crypto.randomUUID()}`,
      intervalMs: 60_000,
      taskTemplate: "Run it",
      createdBy: victim.id,
    });

    // Human-free test graph: scheduled task + inherited child + grandchild,
    // explicit handoff to admin (stays non-human-free), and a scheduled
    // workflow run created by victim with a root + child task.
    const root = await createTaskExtended("scheduled by victim", {
      source: "schedule",
      requestedByUserId: victim.id,
    });
    const child = await createTaskExtended("inherits requester", { parentTaskId: root.id });
    const grandchild = await createTaskExtended("grandchild", { parentTaskId: child.id });
    const handoff = await createTaskExtended("handoff to admin", {
      parentTaskId: root.id,
      requestedByUserId: admin.id,
    });
    const wf = await createWorkflow({
      name: `delete-hf-wf-${crypto.randomUUID()}`,
      definition: { nodes: [] },
    });
    const scheduledRunId = crypto.randomUUID();
    await createWorkflowRun({
      id: scheduledRunId,
      workflowId: wf.id,
      triggerType: "schedule",
      createdBy: victim.id,
    });
    const wfRoot = await createTaskExtended("scheduled wf root", {
      source: "workflow",
      workflowRunId: scheduledRunId,
    });
    const wfChild = await createTaskExtended("scheduled wf child", { parentTaskId: wfRoot.id });

    // Before delete: all tasks are human-attributed (not human-free).
    const before = await storedFlags();
    for (const id of [root.id, child.id, grandchild.id, handoff.id, wfRoot.id, wfChild.id]) {
      expect(before.get(id)).toBe(false);
    }

    const batches: Array<{ phase: string; changes: number }> = [];
    const job = await createUserDeleteJob({ sourceUserId: victim.id });
    expect(job.targetUserId).toBeNull();

    await runUserMergeJobs({
      batchSize: 2,
      pace: false,
      afterBatch: ({ phase, changes }) => {
        batches.push({ phase, changes });
      },
    });
    await drainHumanFreeReclassifyQueue();

    const done = await getUserMergeJob(job.id);
    expect(done?.status).toBe("done");
    expect(done?.targetUserId).toBeNull();
    expect(done?.error).toBeNull();
    expect(done?.progress["delete-user"]).toBe(1);
    expect(done?.progress["kv_entries.created_by"]).toBe(5);
    expect(done?.progress["workflow-context"]).toBe(3);
    expect(batches.every((b) => b.changes <= 2)).toBe(true);

    expect(await getUserById(victim.id)).toBeNull();
    expect(await countKvRowsOwnedBy(victim.id)).toBe(0);
    expect((await getScheduledTaskById(schedule.id))?.createdBy ?? null).toBeNull();
    for (const runId of runIds) {
      const run = await getWorkflowRun(runId);
      expect(run?.createdBy ?? null).toBeNull();
      expect(
        (run?.context as { swarm?: { requestedByUserId?: string } })?.swarm?.requestedByUserId,
      ).toBeUndefined();
    }
    expect((await getTaskById(root.id))?.requestedByUserId).toBeUndefined();
    expect((await getTaskById(handoff.id))?.requestedByUserId).toBe(admin.id);

    // Human-free flags match the legacy oracle after batched NULL reassignment.
    const after = await storedFlags();
    expect(after.get(root.id)).toBe(true);
    expect(after.get(child.id)).toBe(true);
    expect(after.get(grandchild.id)).toBe(true);
    expect(after.get(handoff.id)).toBe(false);
    expect(after.get(wfRoot.id)).toBe(true);
    expect(after.get(wfChild.id)).toBe(true);
    expectFlagsMatchLegacy(after, await legacyHumanFreeIds());
  });

  test("late tasks written while delete runs are caught by final sweep and reclassified", async () => {
    const admin = await createUser({ name: "SweepKeepAdmin" });
    const victim = await createUser({ name: "SweepDeleteVictim" });
    await setUserRoles(admin.id, ["admin"], null);
    await seedKvRows(victim.id, 5);

    let lateTaskId: string | null = null;
    const job = await createUserDeleteJob({ sourceUserId: victim.id });
    await runUserMergeJobs({
      batchSize: 2,
      pace: false,
      afterBatch: async ({ phase, changes }) => {
        if (phase !== "kv_entries.updated_by" || changes >= 2 || lateTaskId) return;
        const late = await createTaskExtended("late scheduled task", {
          source: "schedule",
          requestedByUserId: victim.id,
        });
        lateTaskId = late.id;
      },
    });
    await drainHumanFreeReclassifyQueue();

    expect(lateTaskId).not.toBeNull();
    expect((await getUserMergeJob(job.id))?.status).toBe("done");
    expect(await getUserById(victim.id)).toBeNull();
    expect((await storedFlags()).get(lateTaskId!)).toBe(true);
    expectFlagsMatchLegacy(await storedFlags(), await legacyHumanFreeIds());
  });

  test("while pending: hidden from GET /api/users, identities/tokens/budget cleared, mutations 409, email freed", async () => {
    await ensureRbacSeedsSynced({ quiet: true });
    const admin = await createUser({ name: "ActiveAdmin", email: "active-admin@x.com" });
    const victim = await createUser({
      name: "DeletingUser",
      email: "deleting-user@x.com",
      emailAliases: ["deleting-alias@x.com"],
    });
    await setUserRoles(admin.id, ["admin"], null);
    await setUserRoles(victim.id, ["requester"], null);
    await linkIdentity(victim.id, "slack", "U_DEL_PENDING", OPERATOR);
    await upsertBudget("user", victim.id, 25);
    const { plaintext } = await mintToken(victim.id, "cli", OPERATOR);
    expect((await authedFetch("/api/whoami", {}, plaintext)).status).toBe(200);

    pauseUserMergeRunnerForTests(true);
    try {
      const r = await deleteViaRoute(victim.id);
      expect(r.status).toBe(202);
      const { job } = (await r.json()) as JobBody;
      expect(job.sourceUserId).toBe(victim.id);
      expect(job.targetUserId).toBeNull();
      expect(job.status).toBe("pending");

      // Immediately disappears from GET /api/users list.
      const listR = await authedFetch("/api/users");
      expect(listR.status).toBe(200);
      const listBody = (await listR.json()) as { users: Array<{ id: string }> };
      expect(listBody.users.map((u) => u.id)).toEqual([admin.id]);

      // GET /api/users/:id still shows the deleting mark until the job finishes.
      const detailR = await authedFetch(`/api/users/${victim.id}`);
      expect(detailR.status).toBe(200);
      const detail = (await detailR.json()) as {
        user: { deletedAt?: string; status: string; identities: unknown[] };
      };
      expect(detail.user.deletedAt).toBeTruthy();
      expect(detail.user.status).toBe("suspended");
      expect(detail.user.identities).toEqual([]);

      // External identity, email, budget, and credentials were cleared immediately.
      expect(await findUserByExternalId("slack", "U_DEL_PENDING")).toBeNull();
      expect(await findUserByEmail("deleting-user@x.com")).toBeNull();
      expect(await findUserByEmail("deleting-alias@x.com")).toBeNull();
      expect(await findUsersByName("DeletingUser")).toEqual([]);
      expect(await getBudget("user", victim.id)).toBeNull();
      expect((await authedFetch("/api/whoami", {}, plaintext)).status).toBe(401);

      // Freed email can be re-created immediately without 409 user_exists.
      const recreate = await authedFetch("/api/users", {
        method: "POST",
        body: JSON.stringify({ name: "Recreated", email: "deleting-user@x.com" }),
      });
      expect(recreate.status).toBe(200);

      // Mutations and repeat deletes return 409 delete_in_progress while job runs.
      const repeat = await deleteViaRoute(victim.id);
      expect(repeat.status).toBe(409);
      expect(((await repeat.json()) as { error: string }).error).toBe("delete_in_progress");

      const patch = await authedFetch(`/api/users/${victim.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "active" }),
      });
      expect(patch.status).toBe(409);
      expect(((await patch.json()) as { error: string }).error).toBe("delete_in_progress");

      const rolePut = await authedFetch(`/api/users/${victim.id}/roles`, {
        method: "PUT",
        body: JSON.stringify({ roles: ["admin"] }),
      });
      expect(rolePut.status).toBe(409);
      expect(((await rolePut.json()) as { error: string }).error).toBe("delete_in_progress");

      const mergeAttempt = await mergeViaRoute(admin.id, victim.id);
      expect(mergeAttempt.status).toBe(409);
      expect(((await mergeAttempt.json()) as { error: string }).error).toBe("delete_in_progress");
    } finally {
      pauseUserMergeRunnerForTests(false);
    }

    await runUserMergeJobs({ pace: false });
    expect(await getUserById(victim.id)).toBeNull();
    expect((await authedFetch(`/api/users/${victim.id}`)).status).toBe(404);
  });

  test("guards: 409 last_admin, 400 self_delete, 403 non-admin, 403 auditor via user token, 404 unknown", async () => {
    await ensureRbacSeedsSynced({ quiet: true });
    const adminA = await createUser({ name: "AdminOne", email: "a1@x.com" });
    const adminB = await createUser({ name: "AdminTwo", email: "a2@x.com" });
    const auditor = await createUser({ name: "AuditorTarget", email: "aud@x.com" });
    const requester = await createUser({ name: "RequesterUser", email: "req@x.com" });
    await setUserRoles(adminA.id, ["admin"], null);
    await setUserRoles(adminB.id, ["admin"], null);
    await setUserRoles(auditor.id, ["requester", "auditor"], null);
    await setUserRoles(requester.id, ["requester"], null);

    const { plaintext: adminAToken } = await mintToken(adminA.id, "admin-a", OPERATOR);
    const { plaintext: requesterToken } = await mintToken(requester.id, "req", OPERATOR);

    // 404 unknown user.
    expect((await deleteViaRoute("no-such-user")).status).toBe(404);

    // 403 for non-admin user.
    expect((await deleteViaRoute(adminB.id, requesterToken)).status).toBe(403);

    // 400 self_delete when an admin tries to delete themselves.
    const selfResp = await deleteViaRoute(adminA.id, adminAToken);
    expect(selfResp.status).toBe(400);
    expect(((await selfResp.json()) as { error: string }).error).toBe("self_delete");

    // 403 when an admin user-token tries to delete a user holding an operator-granted role (auditor).
    expect((await deleteViaRoute(auditor.id, adminAToken)).status).toBe(403);
    // Operator key CAN delete the auditor.
    expect((await deleteViaRoute(auditor.id)).status).toBe(202);
    await runUserMergeJobs({ pace: false });
    expect(await getUserById(auditor.id)).toBeNull();

    // Deleting adminB while runner is paused leaves adminA as the only live admin.
    pauseUserMergeRunnerForTests(true);
    try {
      expect((await deleteViaRoute(adminB.id, adminAToken)).status).toBe(202);
      // Now adminA is the last active admin -> operator cannot delete adminA either.
      const lastAdminResp = await deleteViaRoute(adminA.id);
      expect(lastAdminResp.status).toBe(409);
      expect(((await lastAdminResp.json()) as { error: string }).error).toBe("last_admin");
    } finally {
      pauseUserMergeRunnerForTests(false);
    }
    await runUserMergeJobs({ pace: false });
    expect(await getUserById(adminB.id)).toBeNull();
    expect(await getUserById(adminA.id)).not.toBeNull();
  });

  test("repeating DELETE on a user whose delete job failed re-queues that job", async () => {
    const admin = await createUser({ name: "RetryDelAdmin" });
    const victim = await createUser({ name: "RetryDelVictim" });
    await setUserRoles(admin.id, ["admin"], null);
    await setUserRoles(victim.id, ["requester"], null);
    await seedKvRows(victim.id, 2);

    pauseUserMergeRunnerForTests(true);
    const first = await deleteViaRoute(victim.id);
    expect(first.status).toBe(202);
    const { job } = (await first.json()) as JobBody;

    await getDbClient().run(
      "UPDATE user_merge_jobs SET status = 'failed', error = 'disk full', attempts = ? WHERE id = ?",
      [USER_MERGE_MAX_ATTEMPTS, job.id],
    );

    const again = await deleteViaRoute(victim.id);
    expect(again.status).toBe(202);
    const requeued = ((await again.json()) as JobBody).job;
    expect(requeued.id).toBe(job.id);
    expect(requeued.status).toBe("pending");
    expect(requeued.targetUserId).toBeNull();
    expect(requeued.attempts).toBe(0);

    pauseUserMergeRunnerForTests(false);
    await runUserMergeJobs({ pace: false });
    expect((await getUserMergeJob(job.id))?.status).toBe("done");
    expect(await getUserById(victim.id)).toBeNull();
    expect(await countKvRowsOwnedBy(victim.id)).toBe(0);
  });

  test("conflict 409 merge_in_progress when deleting a user with an active merge job", async () => {
    const target = await createUser({ name: "ConflictTarget" });
    const source = await createUser({ name: "ConflictSource" });
    pauseUserMergeRunnerForTests(true);
    try {
      expect((await mergeViaRoute(target.id, source.id)).status).toBe(202);
      const delSource = await deleteViaRoute(source.id);
      expect(delSource.status).toBe(409);
      expect(((await delSource.json()) as { error: string }).error).toBe("merge_in_progress");
      const delTarget = await deleteViaRoute(target.id);
      expect(delTarget.status).toBe(409);
      expect(((await delTarget.json()) as { error: string }).error).toBe("merge_in_progress");
    } finally {
      pauseUserMergeRunnerForTests(false);
    }
    await runUserMergeJobs({ pace: false });
  });

  test("deletion protects personal OAuth, private sessions, named shares, role bindings, in-tx write guards, and paged workflow task reclassification", async () => {
    await ensureRbacSeedsSynced({ quiet: true });
    const admin = await createUser({ name: "SecAdmin", email: "sec-admin@x.com" });
    const victim = await createUser({ name: "SecVictim", email: "sec-victim@x.com" });
    const sharedPeer = await createUser({ name: "SecSharedPeer", email: "sec-peer@x.com" });
    const stranger = await createUser({ name: "SecStranger", email: "sec-stranger@x.com" });
    await setUserRoles(admin.id, ["admin"], null);
    await setUserRoles(victim.id, ["requester"], null);
    await setUserRoles(sharedPeer.id, ["requester"], null);
    await setUserRoles(stranger.id, ["requester"], null);

    // B1: Personal MCP OAuth token + pending flow alongside a shared MCP OAuth token.
    const mcpSrv = await createMcpServer({
      name: `sec-oauth-srv-${crypto.randomUUID().slice(0, 8)}`,
      scope: "global",
      transport: "http",
      url: "https://mcp.example.test",
    });
    const oauthBase = {
      mcpServerId: mcpSrv.id,
      resourceUrl: "https://mcp.example.test",
      authorizationServerIssuer: "https://auth.example.test",
      authorizeUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      clientSource: "preregistered" as const,
      redirectUri: "https://swarm.example.test/cb",
    };
    await upsertMcpOAuthToken({
      ...oauthBase,
      userId: null,
      accessToken: "shared-secret-token",
    });
    await upsertMcpOAuthToken({
      ...oauthBase,
      userId: victim.id,
      accessToken: "victim-personal-token",
    });
    await insertMcpOAuthPending({
      ...oauthBase,
      state: `victim-pending-${crypto.randomUUID()}`,
      userId: victim.id,
      codeVerifier: "verifier-123",
    });

    // B10: Workspace tracker OAuth authorization (Linear, mcpServerId = null) installed by victim.
    await upsertOAuthApp("linear", {
      clientId: "linear-client",
      clientSecret: "linear-secret",
      authorizeUrl: "https://linear.app/oauth/authorize",
      tokenUrl: "https://api.linear.app/oauth/token",
      redirectUri: "https://swarm.example.test/api/oauth/callback",
      scopes: "read,write",
    });
    const linearApp = await getOAuthApp("linear");
    if (!linearApp) throw new Error("expected workspace linear app");
    const linearAuth = await upsertAuthorization({
      appId: linearApp.id,
      label: "default",
      userId: victim.id,
      connectedByUserId: victim.id,
      accessToken: "workspace-linear-token",
      status: "active",
    });

    // B2: Private session owned by victim, shared read-only with sharedPeer (not stranger).
    const privateRoot = await createTaskExtended("victim private session", {
      source: "ui",
      requestedByUserId: victim.id,
    });
    await setSessionShares(
      { id: privateRoot.id, requestedByUserId: victim.id },
      { everyone: "none", users: [{ userId: sharedPeer.id, access: "read" }] },
      victim.id,
    );

    // B3: Victim holds a named share on admin's private session (no everyone share) AND
    // another named share on a session that ALREADY has an active everyone share.
    const adminPrivateRoot = await createTaskExtended("admin private session", {
      source: "ui",
      requestedByUserId: admin.id,
    });
    await setSessionShares(
      { id: adminPrivateRoot.id, requestedByUserId: admin.id },
      { everyone: "none", users: [{ userId: victim.id, access: "write" }] },
      admin.id,
    );
    const adminEveryoneRoot = await createTaskExtended("admin everyone session", {
      source: "ui",
      requestedByUserId: admin.id,
    });
    await setSessionShares(
      { id: adminEveryoneRoot.id, requestedByUserId: admin.id },
      { everyone: "read", users: [{ userId: victim.id, access: "write" }] },
      admin.id,
    );

    // B7: Scheduled workflow run created by victim with 5 tasks to verify paged reclassification.
    const wf = await createWorkflow({
      name: `paged-wf-${crypto.randomUUID()}`,
      definition: { nodes: [] },
    });
    const pagedRunId = crypto.randomUUID();
    await createWorkflowRun({
      id: pagedRunId,
      workflowId: wf.id,
      triggerType: "schedule",
      createdBy: victim.id,
    });
    const wfTaskIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const t = await createTaskExtended(`wf task ${i}`, {
        source: "workflow",
        workflowRunId: pagedRunId,
      });
      wfTaskIds.push(t.id);
    }

    const beforeRequesterCount =
      (await getStorage().repos.rbac.listRoleSummaries()).find((r) => r.name === "requester")
        ?.attachedUserCount ?? 0;

    pauseUserMergeRunnerForTests(true);
    try {
      const delRes = await deleteViaRoute(victim.id);
      expect(delRes.status).toBe(202);

      // B1: Personal OAuth token and pending flow are deleted immediately; shared token stays intact.
      expect(await getMcpOAuthToken(mcpSrv.id, victim.id)).toBeNull();
      expect((await getMcpOAuthToken(mcpSrv.id, null))?.accessToken).toBe("shared-secret-token");
      const pendingCount = await getDbClient().get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM oauth_pending WHERE "userId" = ?',
        [victim.id],
      );
      expect(pendingCount?.n).toBe(0);

      // B8: Role summaries drop victim immediately (polymorphic principal_roles detached in Phase A).
      const duringRequesterCount =
        (await getStorage().repos.rbac.listRoleSummaries()).find((r) => r.name === "requester")
          ?.attachedUserCount ?? 0;
      expect(duringRequesterCount).toBe(beforeRequesterCount - 1);

      // B5: In-transaction write guards reject profile, role, credential, identity, and OAuth writes.
      await expect(updateUser(victim.id, { email: "restored@x.com" })).rejects.toBeInstanceOf(
        UserDeletingError,
      );
      await expect(linkIdentity(victim.id, "slack", "U_LATE", OPERATOR)).rejects.toBeInstanceOf(
        UserDeletingError,
      );
      await expect(mintToken(victim.id, "late", OPERATOR)).rejects.toBeInstanceOf(
        UserDeletingError,
      );
      await expect(setUserRoles(victim.id, ["admin"], null)).rejects.toBeInstanceOf(
        UserDeletingError,
      );
      await expect(createConnectorCode(victim.id, "late", OPERATOR)).rejects.toBeInstanceOf(
        UserDeletingError,
      );
      await expect(upsertBudget("user", victim.id, 10)).rejects.toBeInstanceOf(UserDeletingError);
      await expect(
        upsertMcpOAuthToken({ ...oauthBase, userId: victim.id, accessToken: "late-token" }),
      ).rejects.toBeInstanceOf(UserDeletingError);
      await expect(
        insertMcpOAuthPending({
          ...oauthBase,
          state: `late-pending-${crypto.randomUUID()}`,
          userId: victim.id,
          codeVerifier: "late-verifier",
        }),
      ).rejects.toBeInstanceOf(UserDeletingError);
    } finally {
      pauseUserMergeRunnerForTests(false);
    }

    const batches: Array<{ phase: string; changes: number }> = [];
    await runUserMergeJobs({
      batchSize: 2,
      pace: false,
      afterBatch: ({ phase, changes }) => {
        batches.push({ phase, changes });
      },
    });
    await drainHumanFreeReclassifyQueue();

    expect(await getUserById(victim.id)).toBeNull();

    // B1: Shared MCP OAuth token is still the original shared token, never replaced by victim's.
    expect((await getMcpOAuthToken(mcpSrv.id, null))?.accessToken).toBe("shared-secret-token");

    // B10: Workspace Linear authorization installed by victim stays active with userId cleared.
    const linearAuthAfter = await getAuthorizationById(linearAuth.id);
    expect(linearAuthAfter).not.toBeNull();
    expect(linearAuthAfter?.status).toBe("active");
    expect(linearAuthAfter?.accessToken).toBe("workspace-linear-token");
    expect(linearAuthAfter?.userId).toBeNull();
    expect(linearAuthAfter?.connectedByUserId).toBeNull();

    // B2: Victim's private session remains private to unrelated viewers and guests,
    // while sharedPeer retains only read access (not owner).
    expect(await sessionAccess(stranger.id, privateRoot.id)).toBe("none");
    expect(await sessionAccess(null, privateRoot.id)).toBe("none");
    expect(await sessionAccess(sharedPeer.id, privateRoot.id)).toBe("read");

    // B3: Victim's named shares did NOT become everyone grants and did NOT collide with existing ones.
    expect(await listActiveSessionShares(adminPrivateRoot.id)).toEqual([]);
    expect(await sessionAccess(stranger.id, adminPrivateRoot.id)).toBe("none");
    const activeEveryone = await listActiveSessionShares(adminEveryoneRoot.id);
    expect(activeEveryone).toHaveLength(1);
    expect(activeEveryone[0]?.userId).toBeNull();
    expect(activeEveryone[0]?.access).toBe("read");

    // B7: Workflow task reclassification was paged at <= 2 tasks per transaction and matches oracle.
    const reclassifyBatches = batches.filter(
      (b) => b.phase === "workflow_runs.created_by:reclassify",
    );
    expect(reclassifyBatches.length).toBeGreaterThanOrEqual(3);
    expect(reclassifyBatches.every((b) => b.changes <= 2)).toBe(true);
    const flags = await storedFlags();
    for (const id of wfTaskIds) expect(flags.get(id)).toBe(true);
    expectFlagsMatchLegacy(flags, await legacyHumanFreeIds());

    // B8: No orphan principal_roles rows remain for victim.
    const orphanRoles = await getDbClient().get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM principal_roles WHERE "principalType" = \'user\' AND "principalId" = ?',
      [victim.id],
    );
    expect(orphanRoles?.n).toBe(0);
  });

  test("B11: restart after workflow_runs.created_by clears still reclassifies all workflow tasks", async () => {
    const admin = await createUser({ name: "Crash Admin", email: "crash-admin@x.com" });
    const victim = await createUser({ name: "Crash Victim", email: "crash-victim@x.com" });
    await setUserRoles(admin.id, ["admin"], null);
    await setUserRoles(victim.id, ["requester"], null);

    const wf = await createWorkflow({
      name: `crash-wf-${crypto.randomUUID()}`,
      definition: { nodes: [] },
    });
    const runId = crypto.randomUUID();
    await createWorkflowRun({
      id: runId,
      workflowId: wf.id,
      triggerType: "schedule",
      createdBy: victim.id,
    });
    const taskIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const t = await createTaskExtended(`crash wf task ${i}`, {
        source: "workflow",
        workflowRunId: runId,
      });
      taskIds.push(t.id);
    }

    pauseUserMergeRunnerForTests(true);
    let jobId = "";
    try {
      const delRes = await deleteViaRoute(victim.id);
      expect(delRes.status).toBe(202);
      const body = (await delRes.json()) as { job: { id: string } };
      jobId = body.job.id;
    } finally {
      pauseUserMergeRunnerForTests(false);
    }

    // Crash immediately after workflow_runs.created_by commits (before any reclassification page).
    let crashedOnce = false;
    await runUserMergeJobs({
      batchSize: 2,
      pace: false,
      retryDelayMs: () => 60_000,
      afterBatch: ({ phase }) => {
        if (phase === "workflow_runs.created_by" && !crashedOnce) {
          crashedOnce = true;
          throw new Error("simulated crash after clearing workflow_runs.created_by");
        }
      },
    });
    expect(crashedOnce).toBe(true);
    clearUserMergeRetryTimersForTests();

    // Verify workflow_runs.created_by is already NULL, tasks are NOT yet reclassified,
    // and the durable cursor is persisted in user_merge_jobs.progress.
    expect((await getWorkflowRun(runId))?.createdBy ?? null).toBeNull();
    const rawRow = await getStorage().repos.users.findMergeJob(jobId);
    expect(rawRow?.progress).toContain("_pendingWorkflowReclassify");
    expect(rawRow?.progress).toContain(runId);
    // Public API progress still strips internal cursor metadata (numbers only).
    const publicJob = await getUserMergeJob(jobId);
    expect(publicJob?.progress).not.toHaveProperty("_pendingWorkflowReclassify");

    // Simulate process restart: resumeUserMergeJobs + second drain completes reclassification.
    await resumeUserMergeJobs({ batchSize: 2, pace: false });
    await runUserMergeJobs({ batchSize: 2, pace: false });
    await drainHumanFreeReclassifyQueue();

    const finished = await getUserMergeJob(jobId);
    expect(finished?.status).toBe("done");
    expect(await getUserById(victim.id)).toBeNull();
    const flags = await storedFlags();
    for (const id of taskIds) expect(flags.get(id)).toBe(true);
    expectFlagsMatchLegacy(flags, await legacyHumanFreeIds());
  });
});
