/**
 * Counterexamples from the TLA+ heartbeat model (specs/tla/heartbeat/).
 *
 * Each test replays one TLC trace against a real temp SQLite DB, calling the
 * functions ACTIONS.md maps each trace step to. A test that passes on main
 * means the trace was model drift, not a bug.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getActiveSessionForTask,
  getChildTasks,
  getDbClient,
  getTaskById,
  initDb,
  insertActiveSession,
  startTask,
  upsertSwarmConfig,
} from "../be/db";
import { runRebootSweep, setBeforeHeartbeatSupersedeForTests } from "../heartbeat/heartbeat";

const TEST_DB_PATH = "./test-heartbeat-reboot-live.sqlite";

async function backdateTask(taskId: string, isoTime: string): Promise<void> {
  await getDbClient().run("UPDATE agent_tasks SET lastUpdatedAt = ? WHERE id = ?", [
    isoTime,
    taskId,
  ]);
}

describe("Reboot sweep live sessions (TLA+ counterexample)", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist
    }
    closeDb();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    for (const path of [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) {
      try {
        await unlink(path);
      } catch {
        // Files may not exist
      }
    }
  });

  beforeEach(async () => {
    setBeforeHeartbeatSupersedeForTests(null);
    const db = getDbClient();
    await db.run("DELETE FROM agent_tasks");
    await db.run("DELETE FROM agents");
    await db.run("DELETE FROM active_sessions");
  });

  // Trace: PollStart -> RegisterSession -> ApiCrash -> ApiBoot -> RebootFail (NoLiveKill).
  test("reboot sweep does not fail a live worker whose last tool call was shortly before the API restart", async () => {
    const gs = globalThis as typeof globalThis & { __runId?: string };
    const original = gs.__runId;
    const bootTime = Date.now();
    gs.__runId = `run_${bootTime}`;
    try {
      const agent = await createAgent({ name: "live-worker", isLead: false, status: "busy" });
      const task = await createTaskExtended("Long model call", { agentId: agent.id });
      await startTask(task.id);
      await backdateTask(task.id, new Date(bootTime - 60_000).toISOString());

      // Worker container kept running through the API deploy. Its last
      // PostToolUse heartbeat landed 30s before the new API process booted.
      await insertActiveSession({
        agentId: agent.id,
        taskId: task.id,
        triggerType: "task_assigned",
      });
      await getDbClient().run("UPDATE active_sessions SET lastHeartbeatAt = ? WHERE taskId = ?", [
        new Date(bootTime - 30_000).toISOString(),
        task.id,
      ]);

      await runRebootSweep();

      expect((await getTaskById(task.id))?.status).toBe("in_progress");
      expect(await getActiveSessionForTask(task.id)).not.toBeNull();
    } finally {
      gs.__runId = original;
    }
  });

  test("reboot retry child keeps the failed task's model pin", async () => {
    const gs = globalThis as typeof globalThis & { __runId?: string };
    const original = gs.__runId;
    const bootTime = Date.now();
    gs.__runId = `run_${bootTime}`;
    try {
      const agent = await createAgent({ name: "dead-worker", isLead: false, status: "busy" });
      const task = await createTaskExtended("Pinned-model audit", {
        agentId: agent.id,
        model: "claude-fable-5-1",
      });
      await startTask(task.id);
      await getDbClient().run(
        "UPDATE agent_tasks SET resolvedModel = ?, modelSource = 'model', claudeSessionId = 'sess-1' WHERE id = ?",
        ["claude-fable-5-1", task.id],
      );
      await backdateTask(task.id, new Date(bootTime - 60_000).toISOString());

      // No active session: the worker died with the old API process.
      await runRebootSweep();

      expect((await getTaskById(task.id))?.status).toBe("failed");
      const [retry] = await getChildTasks(task.id);
      expect(retry?.tags).toContain("reboot-retry");
      expect(retry?.model).toBe("claude-fable-5-1");
    } finally {
      gs.__runId = original;
    }
  });
  test("native reboot recovery stays on its offline worker and preserves the selector", async () => {
    const gs = globalThis as typeof globalThis & { __runId?: string };
    const original = gs.__runId;
    const bootTime = Date.now();
    gs.__runId = `run_${bootTime}`;
    try {
      const agent = await createAgent({
        name: "native-dead-worker",
        isLead: false,
        status: "offline",
        provider: "opencode",
      });
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: agent.id,
        key: "OPENCODE_ALLOWED_AGENTS",
        value: JSON.stringify([
          { id: "project-reviewer", fingerprint: `sha256:${"a".repeat(64)}` },
        ]),
      });
      const task = await createTaskExtended("Native retry audit", {
        agentId: agent.id,
        opencodeAgent: "project-reviewer",
      });
      await startTask(task.id);
      await backdateTask(task.id, new Date(bootTime - 60_000).toISOString());
      await runRebootSweep();
      const [retry] = await getChildTasks(task.id);
      expect(retry?.opencodeAgent).toBe("project-reviewer");
      expect(retry?.agentId).toBe(agent.id);
    } finally {
      gs.__runId = original;
    }
  });
});
