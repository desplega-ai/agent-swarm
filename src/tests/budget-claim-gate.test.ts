// Phase 3: server-side budget admission gate tests.
//
// Exercises `handlePoll` (the `/api/poll` HTTP handler) and the MCP
// `task-action` `accept` action directly with mocked req/res so we don't have
// to spin up a full HTTP server. Each test starts from an empty DB.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createSessionCost,
  createTaskExtended,
  getAgentById,
  getDbClient,
  initDb,
} from "../be/db";
import { handlePoll } from "../http/poll";

const TEST_DB_PATH = "./test-budget-claim-gate.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

beforeAll(() => {
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

beforeEach(async () => {
  const client = getDbClient();
  // Clear data from previous test, leave schema in place. Delete task-graph
  // tables in dependency order so FKs don't trip.
  await client.run("DELETE FROM session_costs");
  await client.run("DELETE FROM budget_refusal_notifications");
  await client.run("DELETE FROM budgets");
  await client.run("DELETE FROM agent_tasks");
  await client.run("DELETE FROM agents");
});

// ─── Helpers ────────────────────────────────────────────────────────────────

interface PollResponse {
  status: number;
  body: { trigger: { type: string; [key: string]: unknown } | null } | { error: string };
}

/**
 * Direct invocation of `handlePoll`. We use real Bun-built ServerResponse-ish
 * mocks rather than spawning the API server — much faster and isolates the
 * test surface to the gate itself.
 */
async function callPoll(agentId: string | undefined): Promise<PollResponse> {
  let status = 200;
  let bodyStr = "";
  const headers: Record<string, string> = {};

  const req = {
    method: "GET",
    url: "/api/poll",
    headers: agentId ? { "x-agent-id": agentId } : {},
  } as unknown as Parameters<typeof handlePoll>[0];

  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    writeHead(code: number, h?: Record<string, string>) {
      status = code;
      if (h) {
        for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      }
    },
    end(body?: string) {
      bodyStr = body ?? "";
    },
  } as unknown as Parameters<typeof handlePoll>[1];

  const handled = await handlePoll(req, res, ["api", "poll"], new URLSearchParams(), agentId);
  if (!handled) throw new Error("handlePoll did not handle the request");

  return { status, body: bodyStr ? JSON.parse(bodyStr) : null };
}

async function insertBudget(
  scope: "global" | "agent",
  scopeId: string,
  dailyBudgetUsd: number,
): Promise<void> {
  const now = Date.now();
  await getDbClient().run(
    "INSERT INTO budgets (scope, scope_id, daily_budget_usd, createdAt, lastUpdatedAt) VALUES (?, ?, ?, ?, ?)",
    [scope, scopeId, dailyBudgetUsd, now, now],
  );
}

async function insertSpend(agentId: string, totalCostUsd: number): Promise<void> {
  await createSessionCost({
    sessionId: `sess-${crypto.randomUUID()}`,
    agentId,
    totalCostUsd,
    durationMs: 1_000,
    numTurns: 1,
    model: "test-model",
  });
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("Phase 3 — /api/poll budget admission gate", () => {
  test("budgets present but spend below ceiling → trigger=task_assigned", async () => {
    const worker = await createAgent({
      name: "w-below",
      isLead: false,
      status: "idle",
      maxTasks: 1,
    });
    await insertBudget("agent", worker.id, 10.0);
    await insertSpend(worker.id, 1.0); // well below 10.0
    const task = await createTaskExtended("budgeted task", { agentId: worker.id });

    const { body } = await callPoll(worker.id);
    if ("error" in body) throw new Error("unexpected error response");
    expect(body.trigger?.type).toBe("task_assigned");
    expect((body.trigger as { taskId: string }).taskId).toBe(task.id);
  });

  test("global budget blown → trigger=budget_refused with cause='global'", async () => {
    const worker = await createAgent({
      name: "w-glob",
      isLead: false,
      status: "idle",
      maxTasks: 1,
    });
    await insertBudget("global", "", 0.01);
    await insertSpend(worker.id, 0.1); // blows the global budget
    await createTaskExtended("blocked-by-global", { agentId: worker.id });

    const { body } = await callPoll(worker.id);
    if ("error" in body) throw new Error("unexpected error response");
    expect(body.trigger?.type).toBe("budget_refused");
    expect((body.trigger as { cause: string }).cause).toBe("global");
    expect((body.trigger as { globalSpend: number }).globalSpend).toBe(0.1);
    expect((body.trigger as { globalBudget: number }).globalBudget).toBe(0.01);
    // Agent fields must not be present (cause=global).
    expect((body.trigger as { agentSpend?: number }).agentSpend).toBeUndefined();
  });

  test("budget refusal in pool path: blows the gate without claiming an unassigned task", async () => {
    const worker = await createAgent({
      name: "w-pool",
      isLead: false,
      status: "idle",
      maxTasks: 1,
    });
    await insertBudget("agent", worker.id, 0.01);
    await insertSpend(worker.id, 0.5);
    // Unassigned (pool) task — no `agentId`.
    const pooled = await createTaskExtended("pool task", {});
    expect(pooled.status).toBe("unassigned");

    const { body } = await callPoll(worker.id);
    if ("error" in body) throw new Error("unexpected error response");
    expect(body.trigger?.type).toBe("budget_refused");

    // The pool task must still be unassigned (refusal short-circuited claim).
    const row = await getDbClient().get<{ status: string }>(
      "SELECT status FROM agent_tasks WHERE id = ?",
      [pooled.id],
    );
    expect(row?.status).toBe("unassigned");
  });

  test("two-agent race: only one task is claimed; the other gets task_assigned for a different task or null", async () => {
    const w1 = await createAgent({ name: "race-1", isLead: false, status: "idle", maxTasks: 1 });
    const w2 = await createAgent({ name: "race-2", isLead: false, status: "idle", maxTasks: 1 });
    // One unassigned task in the pool.
    const t = await createTaskExtended("race task", {});
    expect(t.status).toBe("unassigned");

    // Sequentially poll both; race correctness is enforced by SQLite
    // serialization, so even back-to-back the atomic UPDATE WHERE
    // status='unassigned' guarantees only one wins.
    const r1 = await callPoll(w1.id);
    const r2 = await callPoll(w2.id);

    if ("error" in r1.body || "error" in r2.body) throw new Error("unexpected error");
    const triggers = [r1.body.trigger, r2.body.trigger];
    const claimedTriggers = triggers.filter((t) => t?.type === "task_assigned");
    const nullTriggers = triggers.filter((t) => t === null);
    expect(claimedTriggers).toHaveLength(1);
    expect(nullTriggers).toHaveLength(1);
  });

  test("pool claim marks the agent busy before the poll transaction returns", async () => {
    const worker = await createAgent({
      name: "claim-status",
      isLead: false,
      status: "idle",
      maxTasks: 1,
    });
    const pooled = await createTaskExtended("claim status task", {});

    expect((await getAgentById(worker.id))?.status).toBe("idle");

    const { body } = await callPoll(worker.id);

    if ("error" in body) throw new Error("unexpected error response");
    expect(body.trigger?.type).toBe("task_assigned");
    expect((body.trigger as { taskId: string }).taskId).toBe(pooled.id);
    expect((await getAgentById(worker.id))?.status).toBe("busy");
  });
});
