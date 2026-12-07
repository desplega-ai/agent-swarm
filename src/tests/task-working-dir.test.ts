import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getPausedTasksForAgent,
  getTaskById,
  initDb,
  pauseTask,
  startTask,
} from "../be/db";

const TEST_DB_PATH = "./test-task-working-dir.sqlite";

describe("Task Working Directory", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  // ---------------------------------------------------------------------------
  // DB round-trip (dir field persists through create/read)
  // ---------------------------------------------------------------------------
  describe("DB round-trip", () => {
    test("task with vcsRepo and dir stores both", async () => {
      const task = await createTaskExtended("test task with both", {
        agentId: "dir-test-agent-1",
        dir: "/workspace/repos/agent-swarm",
        vcsRepo: "desplega-ai/agent-swarm",
      });

      const retrieved = await getTaskById(task.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.dir).toBe("/workspace/repos/agent-swarm");
      expect(retrieved!.vcsRepo).toBe("desplega-ai/agent-swarm");
    });
  });

  // ---------------------------------------------------------------------------
  // Paused tasks include dir and vcsRepo
  // ---------------------------------------------------------------------------
  describe("paused tasks with dir/vcsRepo", () => {
    const agentId = "dir-test-agent-pause";

    beforeAll(async () => {
      await createAgent({
        id: agentId,
        name: "Dir Pause Agent",
        isLead: false,
        status: "idle",
      });
    });

    test("getPausedTasksForAgent returns both dir and vcsRepo", async () => {
      const task = await createTaskExtended("pausable task with both", {
        agentId,
        dir: "/workspace/repos/agent-swarm",
        vcsRepo: "desplega-ai/agent-swarm",
      });

      await startTask(task.id);
      await pauseTask(task.id);

      const paused = await getPausedTasksForAgent(agentId);
      const found = paused.find((t) => t.id === task.id);
      expect(found).toBeDefined();
      expect(found!.dir).toBe("/workspace/repos/agent-swarm");
      expect(found!.vcsRepo).toBe("desplega-ai/agent-swarm");
    });
  });
});
