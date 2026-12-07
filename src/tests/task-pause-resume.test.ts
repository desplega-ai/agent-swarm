import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getAgentById,
  getDbClient,
  getTaskById,
  initDb,
  pauseTask,
  resumeTask,
  startTask,
  updateAgentStatusFromCapacity,
} from "../be/db";

const TEST_DB_PATH = "./test-task-pause-resume.sqlite";

describe("Task Pause/Resume", () => {
  beforeAll(async () => {
    // Clean up any existing test database
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }

    // Initialize test database
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    // Close database
    closeDb();

    // Clean up test database file
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  describe("pauseTask database function", () => {
    test("should pause an in_progress task", async () => {
      const leadAgent = await createAgent({
        id: "lead-agent-pause",
        name: "Lead Agent",
        isLead: true,
        status: "idle",
      });

      const workerAgent = await createAgent({
        id: "worker-agent-pause",
        name: "Worker Agent",
        isLead: false,
        status: "idle",
      });

      const task = await createTaskExtended("Task to pause", {
        creatorAgentId: leadAgent.id,
        agentId: workerAgent.id,
      });

      // Start the task first
      await startTask(task.id);
      const startedTask = await getTaskById(task.id);
      expect(startedTask?.status).toBe("in_progress");

      // Now pause it
      const paused = await pauseTask(task.id);

      expect(paused).not.toBeNull();
      expect(paused?.status).toBe("paused");
      expect(paused?.agentId).toBe(workerAgent.id); // Agent assignment retained
    });

    test("should not pause a completed task", async () => {
      const task = await createTaskExtended("Completed task for pause test", {
        creatorAgentId: "lead-agent-pause",
      });

      // Manually mark as completed via SQL
      await getDbClient().run(
        "UPDATE agent_tasks SET status = 'completed', finishedAt = ? WHERE id = ?",
        [new Date().toISOString(), task.id],
      );

      const completedTask = await getTaskById(task.id);
      expect(completedTask?.status).toBe("completed");

      const result = await pauseTask(task.id);
      expect(result).toBeNull();
    });
  });

  describe("resumeTask database function", () => {
    test("should resume a paused task", async () => {
      const workerAgent = await createAgent({
        id: "worker-resume-test",
        name: "Worker Resume",
        isLead: false,
        status: "idle",
      });

      const task = await createTaskExtended("Task to resume", {
        creatorAgentId: "lead-agent-pause",
        agentId: workerAgent.id,
      });

      // Start and then pause the task
      await startTask(task.id);
      await pauseTask(task.id);

      const pausedTask = await getTaskById(task.id);
      expect(pausedTask?.status).toBe("paused");

      // Now resume it
      const resumed = await resumeTask(task.id);

      expect(resumed).not.toBeNull();
      expect(resumed?.status).toBe("in_progress");
      expect(resumed?.agentId).toBe(workerAgent.id);
    });

    test("should not resume a non-paused task", async () => {
      const workerAgent = await createAgent({
        id: "worker-not-paused",
        name: "Worker Not Paused",
        isLead: false,
        status: "idle",
      });

      const task = await createTaskExtended("Task not paused", {
        creatorAgentId: "lead-agent-pause",
        agentId: workerAgent.id,
      });

      // Start but don't pause
      await startTask(task.id);

      const runningTask = await getTaskById(task.id);
      expect(runningTask?.status).toBe("in_progress");

      const result = await resumeTask(task.id);
      expect(result).toBeNull();
    });
  });

  describe("updateAgentStatusFromCapacity after pause", () => {
    test("should update agent status to idle after task is paused", async () => {
      const agentId = "worker-capacity-pause";
      await createAgent({
        id: agentId,
        name: "Worker Capacity Pause",
        isLead: false,
        status: "busy",
        maxTasks: 1,
      });

      const task = await createTaskExtended("Task for capacity pause test", {
        creatorAgentId: "lead-agent-pause",
        agentId: agentId,
      });

      // Start the task - agent should be busy
      await startTask(task.id);
      let agent = await getAgentById(agentId);
      expect(agent?.status).toBe("busy");

      // Pause the task
      const paused = await pauseTask(task.id);
      expect(paused).not.toBeNull();

      // Update agent status based on capacity
      await updateAgentStatusFromCapacity(agentId);

      agent = await getAgentById(agentId);
      expect(agent?.status).toBe("idle");
    });
  });
});
