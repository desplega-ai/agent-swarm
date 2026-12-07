/**
 * Exhaustive HTTP API Integration Tests
 *
 * Spawns the actual HTTP server with a temporary SQLite database
 * and tests every API endpoint for correct behavior.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { rm, unlink } from "node:fs/promises";
import type { Subprocess } from "bun";
import { Webhook } from "svix";
import { slackContextKey } from "../tasks/context-key";
import { MAX_PROFILE_FILE_LENGTH } from "../utils/constants";
import { SOUL_MD_MAX_CHARS } from "../utils/identity-field-budget";
import { getFreePort, SERVER_BOOT_HOOK_TIMEOUT_MS, waitForServer } from "./test-net";

let TEST_PORT = 0;
const TEST_DB_PATH = `/tmp/test-http-integration-${Date.now()}.sqlite`;
// Keep local-fs uploads out of the repo's ./data/fs (the provider default —
// the attachment test was leaking data/fs/tasks/<id>/ into the worktree).
const TEST_FS_DIR = `/tmp/test-http-integration-fs-${Date.now()}`;
let BASE = "";
const TEST_API_KEY = "example-test-http-integration-key";

let serverProc: Subprocess;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function api(
  method: string,
  path: string,
  opts: { body?: unknown; agentId?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; ok: boolean }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${TEST_API_KEY}`,
    ...opts.headers,
  };
  if (opts.agentId) headers["x-agent-id"] = opts.agentId;

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, ok: res.ok };
}

const get = (p: string, o?: Parameters<typeof api>[2]) => api("GET", p, o);
const post = (p: string, o?: Parameters<typeof api>[2]) => api("POST", p, o);
const put = (p: string, o?: Parameters<typeof api>[2]) => api("PUT", p, o);
const del = (p: string, o?: Parameters<typeof api>[2]) => api("DELETE", p, o);

// ---------------------------------------------------------------------------
// Shared state — IDs created during tests for cross-test references
// ---------------------------------------------------------------------------
const ids = {
  leadAgent: randomUUID(),
  workerAgent: randomUUID(),
  workerAgent2: randomUUID(),
  task: "",
  task2: "",

  config: "",
  repo: "",
  session: "",
};

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

beforeAll(async () => {
  TEST_PORT = await getFreePort();
  BASE = `http://localhost:${TEST_PORT}`;
  // Clean up any leftover test DB
  try {
    await unlink(TEST_DB_PATH);
  } catch {}
  try {
    await unlink(`${TEST_DB_PATH}-wal`);
  } catch {}
  try {
    await unlink(`${TEST_DB_PATH}-shm`);
  } catch {}

  serverProc = Bun.spawn(["bun", "src/http.ts"], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      DATABASE_PATH: TEST_DB_PATH,
      API_KEY: TEST_API_KEY,
      AGENT_FS_LOCAL_DIR: TEST_FS_DIR,
      // Worker containers expose agent-fs credentials. Clear the remote
      // provider selectors so this integration suite uses its isolated dir.
      AGENT_FS_API_URL: "",
      API_AGENT_FS_API_KEY: "",
      AGENT_FS_API_KEY: "",
      CAPABILITIES: "core,task-pool,messaging,profiles,services,scheduling,memory",
      // Disable optional integrations
      SLACK_BOT_TOKEN: "",
      GITHUB_WEBHOOK_SECRET: "",
      AGENTMAIL_API_KEY: "",
    },
    stdout: "ignore",
    stderr: "ignore",
  });

  await waitForServer(`${BASE}/health`);
}, SERVER_BOOT_HOOK_TIMEOUT_MS);

afterAll(async () => {
  if (serverProc) {
    serverProc.kill();
    // Wait for process to exit
    try {
      await serverProc.exited;
    } catch {}
  }
  await Bun.sleep(50);
  try {
    await rm(TEST_FS_DIR, { recursive: true, force: true });
  } catch {}
  try {
    await unlink(TEST_DB_PATH);
  } catch {}
  try {
    await unlink(`${TEST_DB_PATH}-wal`);
  } catch {}
  try {
    await unlink(`${TEST_DB_PATH}-shm`);
  } catch {}
});

// ===========================================================================
// 1. Health & Core
// ===========================================================================

describe("Health & Core", () => {
  test("GET /health returns ok", async () => {
    const { status, body } = await get("/health");
    expect(status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.version).toBeDefined();
    // Unauthenticated: no integration state, Slack included.
    expect(Object.keys(body).sort()).toEqual(["status", "version"]);
  });
});

// ===========================================================================
// 2. Agents
// ===========================================================================

describe("Agents", () => {
  test("POST /api/agents — create lead agent", async () => {
    const { status, body } = await post("/api/agents", {
      agentId: ids.leadAgent,
      body: {
        name: "TestLead",
        isLead: true,
        description: "Lead agent for tests",
        role: "lead",
        capabilities: ["core", "messaging"],
        maxTasks: 3,
      },
    });
    expect(status).toBe(201);
    expect(body.id).toBe(ids.leadAgent);
    expect(body.name).toBe("TestLead");
    expect(body.isLead).toBeTruthy();
  });

  test("POST /api/agents — create worker agent", async () => {
    const { status, body } = await post("/api/agents", {
      agentId: ids.workerAgent,
      body: { name: "TestWorker", role: "worker", maxTasks: 2 },
    });
    expect(status).toBe(201);
    expect(body.id).toBe(ids.workerAgent);
    expect(body.name).toBe("TestWorker");
  });

  test("POST /api/agents — create second worker", async () => {
    const { status, body } = await post("/api/agents", {
      agentId: ids.workerAgent2,
      body: { name: "TestWorker2" },
    });
    expect(status).toBe(201);
    expect(body.id).toBe(ids.workerAgent2);
  });

  test("PUT /api/agents/:id/profile — accepts the raised character cap", async () => {
    const aboveOldCap = "a".repeat(65_537);
    const accepted = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: { heartbeatMd: aboveOldCap },
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.heartbeatMd).toHaveLength(aboveOldCap.length);

    const rejected = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: { heartbeatMd: "a".repeat(MAX_PROFILE_FILE_LENGTH + 1) },
    });
    expect(rejected.status).toBe(400);
  });

  test("PUT /api/agents/:id/profile — persists structured filesystem sync rejections", async () => {
    const current = "s".repeat(SOUL_MD_MAX_CHARS);
    const accepted = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: { soulMd: current, changeSource: "session_sync" },
      agentId: ids.workerAgent,
    });
    expect(accepted.status).toBe(200);

    const rejected = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: { soulMd: `${current}x`, changeSource: "session_sync" },
      agentId: ids.workerAgent,
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.profileSyncRejection).toMatchObject({
      field: "soulMd",
      diskSize: SOUL_MD_MAX_CHARS + 1,
      dbSize: SOUL_MD_MAX_CHARS,
      budget: SOUL_MD_MAX_CHARS,
      delta: 1,
    });

    const query = new URLSearchParams({
      event: "system.profile_sync_rejected",
      agentId: ids.workerAgent,
      dataField: "soulMd",
      limit: "1",
    });
    const events = await get(`/api/events?${query}`, { agentId: ids.workerAgent });
    expect(events.status).toBe(200);
    expect(events.body.events).toHaveLength(1);
    expect(events.body.events[0]).toMatchObject({
      category: "system",
      event: "system.profile_sync_rejected",
      status: "error",
      source: "api",
      agentId: ids.workerAgent,
      data: {
        field: "soulMd",
        diskSize: SOUL_MD_MAX_CHARS + 1,
        dbSize: SOUL_MD_MAX_CHARS,
        budget: SOUL_MD_MAX_CHARS,
        delta: 1,
        changeSource: "session_sync",
      },
    });

    const reconciled = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: { soulMd: current, changeSource: "session_sync" },
      agentId: ids.workerAgent,
    });
    expect(reconciled.status).toBe(200);
    const reconciliationEvents = await get(
      `/api/events?${new URLSearchParams({
        event: "system.profile_sync_reconciled",
        agentId: ids.workerAgent,
        dataField: "soulMd",
        limit: "1",
      })}`,
      { agentId: ids.workerAgent },
    );
    expect(reconciliationEvents.status).toBe(200);
    expect(reconciliationEvents.body.events[0]).toMatchObject({
      event: "system.profile_sync_reconciled",
      status: "ok",
      data: { field: "soulMd", changeSource: "session_sync" },
    });

    const unrelated = await get(
      `/api/events?${new URLSearchParams({
        event: "system.profile_sync_rejected",
        agentId: ids.workerAgent,
        dataField: "toolsMd",
        limit: "1",
      })}`,
      { agentId: ids.workerAgent },
    );
    expect(unrelated.status).toBe(200);
    expect(unrelated.body.events).toHaveLength(0);
  });

  test("PUT /api/agents/:id/profile — expectedHashes drops a stale field, keeps the rest", async () => {
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    const base = "# CLAUDE.md\n\nbase the session materialized";
    const seeded = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: { claudeMd: base, changeSource: "self_edit" },
      agentId: ids.workerAgent,
    });
    expect(seeded.status).toBe(200);

    const reconciledClaudeMd = async () =>
      (
        await get(
          `/api/events?${new URLSearchParams({
            event: "system.profile_sync_reconciled",
            agentId: ids.workerAgent,
            dataField: "claudeMd",
            limit: "100",
          })}`,
          { agentId: ids.workerAgent },
        )
      ).body.events.length as number;
    const before = await reconciledClaudeMd();

    // A copy based on something the DB already moved past: dropped, 200, and
    // the other field of the same sync still lands.
    const stale = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: {
        claudeMd: "stale copy",
        toolsMd: "fresh tools",
        changeSource: "session_sync",
        expectedHashes: { claudeMd: sha("an older materialization") },
      },
      agentId: ids.workerAgent,
    });
    expect(stale.status).toBe(200);
    expect(stale.body.claudeMd).toBe(base);
    expect(stale.body.toolsMd).toBe("fresh tools");
    expect(await reconciledClaudeMd()).toBe(before); // not written → not reconciled
    const conflictEvents = await get(
      `/api/events?${new URLSearchParams({
        event: "system.profile_sync_conflict",
        agentId: ids.workerAgent,
        dataField: "claudeMd",
        limit: "1",
      })}`,
      { agentId: ids.workerAgent },
    );
    expect(conflictEvents.body.events[0]).toMatchObject({
      event: "system.profile_sync_conflict",
      status: "skipped",
      data: {
        field: "claudeMd",
        expectedHash: sha("an older materialization"),
        currentHash: sha(base),
        changeSource: "session_sync",
      },
    });

    // An edit on top of the current value applies.
    const edited = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: {
        claudeMd: "edited in session",
        changeSource: "session_sync",
        expectedHashes: { claudeMd: sha(base) },
      },
      agentId: ids.workerAgent,
    });
    expect(edited.status).toBe(200);
    expect(edited.body.claudeMd).toBe("edited in session");

    const malformed = await put(`/api/agents/${ids.workerAgent}/profile`, {
      body: { claudeMd: "x", expectedHashes: { claudeMd: "not-a-sha256" } },
      agentId: ids.workerAgent,
    });
    expect(malformed.status).toBe(400);
  });
});

// ===========================================================================
// 3. Tasks
// ===========================================================================

describe("Tasks", () => {
  test("POST /api/tasks — create unassigned task", async () => {
    const { status, body } = await post("/api/tasks", {
      agentId: ids.leadAgent,
      body: {
        task: "Integration test task 1",
        taskType: "test",
        tags: ["automated"],
        priority: 75,
      },
    });
    expect(status).toBe(201);
    expect(body.id).toBeDefined();
    expect(body.task).toBe("Integration test task 1");
    expect(body.routingSource).toBe("engine_default");
    ids.task = body.id;
  });

  test("POST /api/tasks — create assigned task", async () => {
    const { status, body } = await post("/api/tasks", {
      agentId: ids.leadAgent,
      body: {
        task: "Integration test task 2",
        agentId: ids.workerAgent,
        routingReason: "human_pinned",
      },
    });
    expect(status).toBe(201);
    expect(body.agentId).toBe(ids.workerAgent);
    expect(body.routingReason).toBe("human_pinned");
    expect(body.routingSource).toBe("declared");
    expect(body.routingNote).toBeUndefined(); // REST deliberately keeps notes optional.
    ids.task2 = body.id;
  });

  test("POST /api/tasks — client-supplied parentTaskId + contextKey cannot persist a Slack route/contextKey mismatch", async () => {
    // A slack-family contextKey backfills slackChannelId/slackThreadTs
    // (src/be/db.ts). Build a parent whose Slack unit lives in channel A this
    // way. Binding a Slack thread needs task.slack.thread.bind, which only the
    // operator key holds, so these calls send no agent id.
    const contextKeyA = slackContextKey({ channelId: "HTTP_CHAN_A", threadTs: "1111.1111" });
    const parent = await post("/api/tasks", {
      body: {
        task: "HTTP parent task in channel A",
        contextKey: contextKeyA,
      },
    });
    expect(parent.status).toBe(201);
    expect(parent.body.slackChannelId).toBe("HTTP_CHAN_A");

    // A child that inherits the parent's Slack unit (via parentTaskId) but
    // carries an explicit contextKey for a DIFFERENT channel B — exactly the
    // client-supplied parentTaskId + contextKey shape the reviewer flagged.
    const contextKeyB = slackContextKey({ channelId: "HTTP_CHAN_B", threadTs: "2222.2222" });
    const child = await post("/api/tasks", {
      body: {
        task: "HTTP child task claiming a different channel via contextKey",
        parentTaskId: parent.body.id,
        contextKey: contextKeyB,
      },
    });
    expect(child.status).toBe(201);

    // The durable contextKey (channel B) must win over the parent-inherited
    // Slack unit (channel A) — a non-override HTTP caller cannot persist the
    // mismatch that misroutes delivery.
    expect(child.body.slackChannelId).toBe("HTTP_CHAN_B");
    expect(child.body.slackThreadTs).toBe("2222.2222");
    expect(child.body.contextKey).toBe(contextKeyB);
  });

  test("POST /api/tasks/:id/finish — terminal retries reject, no-op, or force text only", async () => {
    const agentId = randomUUID();
    const registered = await post("/api/agents", {
      agentId,
      body: { name: "TerminalFinishWorker" },
    });
    expect(registered.status).toBe(201);

    const created = await post("/api/tasks", {
      agentId: ids.leadAgent,
      body: { task: "Terminal finish guard test", agentId, routingReason: "human_pinned" },
    });
    expect(created.status).toBe(201);
    const taskId = created.body.id as string;

    const polled = await get("/api/poll", { agentId });
    expect(polled.status).toBe(200);
    expect(polled.body.trigger?.taskId).toBe(taskId);

    const first = await post(`/api/tasks/${taskId}/finish`, {
      agentId,
      body: { status: "completed", output: "stable output" },
    });
    expect(first.status).toBe(200);
    expect(first.body.success).toBe(true);
    expect(first.body.alreadyFinished).toBe(false);

    const before = await get(`/api/tasks/${taskId}`);
    expect(before.status).toBe(200);
    const terminalSnapshot = {
      status: before.body.status,
      output: before.body.output,
      finishedAt: before.body.finishedAt,
      lastUpdatedAt: before.body.lastUpdatedAt,
      logs: before.body.logs.length,
    };

    const identical = await post(`/api/tasks/${taskId}/finish`, {
      agentId,
      body: { status: "completed", output: "stable output" },
    });
    expect(identical.status).toBe(200);
    expect(identical.body.success).toBe(true);
    expect(identical.body.alreadyFinished).toBe(true);
    expect(identical.body.wasNoOp).toBe(true);

    const differing = await post(`/api/tasks/${taskId}/finish`, {
      agentId,
      body: { status: "completed", output: "discard me" },
    });
    expect(differing.status).toBe(409);
    expect(differing.body.success).toBe(false);
    expect(differing.body.error).toContain("Discarded write");
    expect(differing.body.error).toContain("force: true");

    const afterRejected = await get(`/api/tasks/${taskId}`);
    expect(afterRejected.body.output).toBe(terminalSnapshot.output);
    expect(afterRejected.body.finishedAt).toBe(terminalSnapshot.finishedAt);
    expect(afterRejected.body.logs).toHaveLength(terminalSnapshot.logs);

    const forced = await post(`/api/tasks/${taskId}/finish`, {
      agentId,
      body: { status: "completed", output: "corrected output", force: true },
    });
    expect(forced.status).toBe(200);
    expect(forced.body.success).toBe(true);
    expect(forced.body.alreadyFinished).toBe(true);
    expect(forced.body.wasForcedOverwrite).toBe(true);

    const afterForced = await get(`/api/tasks/${taskId}`);
    expect(afterForced.body.output).toBe("corrected output");
    expect(afterForced.body.status).toBe(terminalSnapshot.status);
    expect(afterForced.body.finishedAt).toBe(terminalSnapshot.finishedAt);
    expect(afterForced.body.lastUpdatedAt).toBe(terminalSnapshot.lastUpdatedAt);
    expect(afterForced.body.logs).toHaveLength(terminalSnapshot.logs);
  });

  test("POST /api/tasks/:id/finish — wrong agent returns 403", async () => {
    // Create a task for worker, try to finish as worker2
    const createRes = await post("/api/tasks", {
      agentId: ids.leadAgent,
      body: {
        task: "Forbidden finish test",
        agentId: ids.workerAgent,
        routingReason: "human_pinned",
      },
    });
    const taskId = createRes.body.id;
    const { status } = await post(`/api/tasks/${taskId}/finish`, {
      agentId: ids.workerAgent2,
      body: { status: "completed" },
    });
    expect(status).toBe(403);
  });
});

// ===========================================================================
// 4b. Task Cancel
// ===========================================================================

describe("Task Cancel", () => {
  let cancelTaskId: string;

  test("POST /api/tasks/:id/cancel — cancel pending task with reason", async () => {
    const { body: t } = await post("/api/tasks", {
      agentId: ids.leadAgent,
      body: { task: "Cancel test - pending task" },
    });
    cancelTaskId = t.id;

    const { status, body } = await post(`/api/tasks/${cancelTaskId}/cancel`, {
      body: { reason: "test cancellation" },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.task).toBeDefined();
    expect(body.task.status).toBe("cancelled");
    expect(body.task.failureReason).toContain("test cancellation");
  });
});

// ===========================================================================
// 11b. Schedule CRUD
// ===========================================================================

describe("Schedule CRUD", () => {
  let scheduleId: string;

  test("POST /api/schedules — create schedule with cron expression", async () => {
    const { status, body } = await post("/api/schedules", {
      body: {
        name: "test-schedule",
        taskTemplate: "Run integration test suite",
        cronExpression: "0 * * * *",
      },
    });
    expect(status).toBe(201);
    expect(body.id).toBeDefined();
    expect(body.name).toBe("test-schedule");
    expect(body.nextRunAt).toBeDefined();
    expect(body.enabled).toBe(true);
    scheduleId = body.id;
  });

  test("PUT /api/schedules/:id — disable schedule clears nextRunAt", async () => {
    const { status, body } = await put(`/api/schedules/${scheduleId}`, {
      body: { enabled: false },
    });
    expect(status).toBe(200);
    expect(body.enabled).toBe(false);
    expect(body.nextRunAt).toBeFalsy();
  });

  test("PUT /api/schedules/:id — re-enable schedule recalculates nextRunAt", async () => {
    const { status, body } = await put(`/api/schedules/${scheduleId}`, {
      body: { enabled: true },
    });
    expect(status).toBe(200);
    expect(body.enabled).toBe(true);
    expect(body.nextRunAt).toBeDefined();
    expect(body.nextRunAt).not.toBeNull();
  });

  test("PUT /api/schedules/:id — cron-based schedule accepts null intervalMs", async () => {
    // Reproduces CAI-1283: dashboard sends null for unused timing field
    const { status, body } = await put(`/api/schedules/${scheduleId}`, {
      body: { cronExpression: "0 2 * * *", intervalMs: null },
    });
    expect(status).toBe(200);
    expect(body.cronExpression).toBe("0 2 * * *");
    // intervalMs omitted from response when not set (null serialized as undefined in JSON)
    expect(body.intervalMs == null).toBe(true);
  });

  test("PUT /api/schedules/:id — interval-based schedule accepts null cronExpression", async () => {
    // Create an interval-based schedule to test against
    const { body: created } = await post("/api/schedules", {
      body: {
        name: "interval-test-cai-1283",
        taskTemplate: "interval task",
        intervalMs: 60000,
      },
    });
    const { status, body } = await put(`/api/schedules/${created.id}`, {
      body: { intervalMs: 60000, cronExpression: null },
    });
    expect(status).toBe(200);
    expect(body.intervalMs).toBe(60000);
    // Clean up
    await del(`/api/schedules/${created.id}`);
  });

  test("POST /api/schedules/:id/run — propagates modelTier to the created task", async () => {
    const { body: created } = await post("/api/schedules", {
      body: {
        name: "model-tier-manual-run",
        taskTemplate: "Run model tier integration test",
        cronExpression: "0 * * * *",
        modelTier: "smart",
      },
    });

    const { status, body } = await post(`/api/schedules/${created.id}/run`);
    expect(status).toBe(200);
    expect(body.task).toBeDefined();
    expect(body.task.model).toBeUndefined();
    expect(body.task.modelTier).toBe("smart");

    await del(`/api/schedules/${created.id}`);
  });
});

// ===========================================================================
// 15. Memory
// ===========================================================================

describe("Memory", () => {
  test("POST /api/memory/index — gates runner session summaries for automatic task classes", async () => {
    const automaticCases = [
      { label: "schedule source", source: "schedule", taskType: "maintenance", tags: [] },
      { label: "system source", source: "system", taskType: "maintenance", tags: [] },
      { label: "scheduled tag", source: "mcp", taskType: "maintenance", tags: ["scheduled"] },
      { label: "schedule tag", source: "mcp", taskType: "maintenance", tags: ["schedule:test"] },
      {
        label: "auto-generated tag",
        source: "mcp",
        taskType: "maintenance",
        tags: ["auto-generated"],
      },
      { label: "heartbeat", source: "mcp", taskType: "heartbeat", tags: [] },
      { label: "heartbeat checklist", source: "mcp", taskType: "heartbeat-checklist", tags: [] },
      { label: "boot triage", source: "mcp", taskType: "boot-triage", tags: [] },
      { label: "health check", source: "mcp", taskType: "health-check", tags: [] },
      {
        label: "monitor suffix",
        source: "mcp",
        taskType: "claude-code-changelog-monitor",
        tags: [],
      },
      { label: "digest suffix", source: "mcp", taskType: "daily-blocker-digest", tags: [] },
    ];

    for (const taskCase of automaticCases) {
      const task = await post("/api/tasks", {
        agentId: ids.leadAgent,
        body: {
          task: `Automatic memory integration test: ${taskCase.label}`,
          agentId: ids.workerAgent,
          routingReason: "human_pinned",
          source: taskCase.source,
          taskType: taskCase.taskType,
          tags: taskCase.tags,
        },
      });
      expect(task.status).toBe(201);

      const { status, body } = await post("/api/memory/index", {
        agentId: ids.workerAgent,
        body: {
          content: `Runner summary that should not persist for ${taskCase.label}.`,
          name: `automatic-session-summary-${taskCase.label}`,
          scope: "agent",
          source: "session_summary",
          sourceTaskId: task.body.id,
        },
      });
      expect(status).toBe(202);
      expect(body.queued).toBe(false);
      expect(body.memoryIds).toEqual([]);
      expect(body.skipped).toBe("automatic_task_memory_disabled");
    }
  });

  test("POST /api/memory/index — keeps runner session summaries for manual tasks", async () => {
    const task = await post("/api/tasks", {
      agentId: ids.leadAgent,
      body: {
        task: "Manual memory integration test",
        agentId: ids.workerAgent,
        routingReason: "human_pinned",
      },
    });
    expect(task.status).toBe(201);

    const { status, body } = await post("/api/memory/index", {
      agentId: ids.workerAgent,
      body: {
        content: "Runner summary that should persist for a manual task.",
        name: "manual-session-summary",
        scope: "agent",
        source: "session_summary",
        sourceTaskId: task.body.id,
      },
    });
    expect(status).toBe(202);
    expect(body.queued).toBe(true);
    expect(body.memoryIds.length).toBeGreaterThan(0);

    const memory = await get(`/api/memory/${body.memoryIds[0]}`, { agentId: ids.workerAgent });
    expect(memory.status).toBe(200);
    expect(memory.body.memory.sourceTaskId).toBe(task.body.id);
  });
});

describe("AgentMail Webhooks (with filters)", () => {
  let AGENTMAIL_PORT = 0;
  const AGENTMAIL_DB = `/tmp/test-agentmail-${Date.now()}.sqlite`;
  let AGENTMAIL_BASE = "";
  const WEBHOOK_SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
  let agentmailProc: Subprocess;

  function signPayload(payload: unknown): { body: string; headers: Record<string, string> } {
    const wh = new Webhook(WEBHOOK_SECRET);
    const msgId = `msg_${randomUUID()}`;
    const timestamp = new Date();
    const body = JSON.stringify(payload);
    const signature = wh.sign(msgId, timestamp, body);
    return {
      body,
      headers: {
        "svix-id": msgId,
        "svix-timestamp": Math.floor(timestamp.getTime() / 1000).toString(),
        "svix-signature": signature,
      },
    };
  }

  async function postWebhook(payload: unknown): Promise<{ status: number; body: unknown }> {
    const signed = signPayload(payload);
    const res = await fetch(`${AGENTMAIL_BASE}/api/agentmail/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signed.headers },
      body: signed.body,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  function makePayload(
    overrides: { inboxId?: string; from?: string | string[]; eventId?: string } = {},
  ) {
    return {
      type: "event",
      event_type: "message.received",
      event_id: overrides.eventId ?? randomUUID(),
      message: {
        message_id: randomUUID(),
        thread_id: randomUUID(),
        inbox_id: overrides.inboxId ?? "bot@x.dev",
        organization_id: "org-1",
        from_: overrides.from ?? "alice@a.com",
        to: [overrides.inboxId ?? "bot@x.dev"],
        cc: [],
        bcc: [],
        reply_to: [],
        subject: "Test",
        preview: "Test email",
        text: "Hello",
        html: null,
        labels: [],
        attachments: [],
        in_reply_to: null,
        references: [],
        timestamp: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    };
  }

  beforeAll(async () => {
    AGENTMAIL_PORT = await getFreePort();
    AGENTMAIL_BASE = `http://localhost:${AGENTMAIL_PORT}`;
    try {
      await unlink(AGENTMAIL_DB);
    } catch {}
    try {
      await unlink(`${AGENTMAIL_DB}-wal`);
    } catch {}
    try {
      await unlink(`${AGENTMAIL_DB}-shm`);
    } catch {}

    agentmailProc = Bun.spawn(["bun", "src/http.ts"], {
      cwd: `${import.meta.dir}/../..`,
      env: {
        ...process.env,
        PORT: String(AGENTMAIL_PORT),
        DATABASE_PATH: AGENTMAIL_DB,
        API_KEY: "",
        CAPABILITIES: "core,task-pool,messaging,profiles",
        SLACK_BOT_TOKEN: "",
        GITHUB_WEBHOOK_SECRET: "",
        AGENTMAIL_WEBHOOK_SECRET: WEBHOOK_SECRET,
        AGENTMAIL_INBOX_DOMAIN_FILTER: "x.dev,y.xyz",
        AGENTMAIL_SENDER_DOMAIN_FILTER: "a.com,b.com",
      },
      stdout: "ignore",
      stderr: "ignore",
    });

    await waitForServer(`${AGENTMAIL_BASE}/health`);

    // Register a lead agent so messages can be routed
    await fetch(`${AGENTMAIL_BASE}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-agent-id": randomUUID() },
      body: JSON.stringify({ name: "TestLead", isLead: true }),
    });
  }, SERVER_BOOT_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (agentmailProc) {
      agentmailProc.kill();
      try {
        await agentmailProc.exited;
      } catch {}
    }
    await Bun.sleep(50);
    try {
      await unlink(AGENTMAIL_DB);
    } catch {}
    try {
      await unlink(`${AGENTMAIL_DB}-wal`);
    } catch {}
    try {
      await unlink(`${AGENTMAIL_DB}-shm`);
    } catch {}
  });

  test("rejects unsigned webhook with 401", async () => {
    const res = await fetch(`${AGENTMAIL_BASE}/api/agentmail/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makePayload()),
    });
    expect(res.status).toBe(401);
  });

  test("accepts signed webhook with allowed inbox + sender", async () => {
    const { status, body } = await postWebhook(
      makePayload({ inboxId: "bot@x.dev", from: "alice@a.com" }),
    );
    expect(status).toBe(200);
    expect(body).toEqual({ received: true });
  });
});
