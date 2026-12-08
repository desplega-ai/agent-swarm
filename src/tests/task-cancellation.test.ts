import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  cancelTask,
  closeDb,
  createAgent,
  createTaskExtended,
  getDbClient,
  getRecentlyCancelledTasksForAgent,
  getTaskById,
  initDb,
  startTask,
} from "../be/db";

const TEST_DB_PATH = "./test-task-cancellation.sqlite";

describe("Task Cancellation", () => {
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

  describe("cancelTask database function", () => {
    test("should cancel a pending task", async () => {
      const leadAgent = await createAgent({
        id: "lead-agent-cancel",
        name: "Lead Agent",
        isLead: true,
        status: "idle",
      });

      const workerAgent = await createAgent({
        id: "worker-agent-cancel",
        name: "Worker Agent",
        isLead: false,
        status: "idle",
      });

      const task = await createTaskExtended("Task to cancel", {
        creatorAgentId: leadAgent.id,
        agentId: workerAgent.id,
      });

      expect(task.status).toBe("pending");

      const cancelled = await cancelTask(task.id, "Test cancellation reason");

      expect(cancelled).not.toBeNull();
      expect(cancelled?.status).toBe("cancelled");
      expect(cancelled?.failureReason).toBe("Test cancellation reason");
      expect(cancelled?.finishedAt).toBeTruthy();
    });

    test("should cancel an in_progress task", async () => {
      const workerAgent = await createAgent({
        id: "worker-in-progress",
        name: "Worker In Progress",
        isLead: false,
        status: "idle",
      });

      const task = await createTaskExtended("Task in progress to cancel", {
        creatorAgentId: "lead-agent-cancel",
        agentId: workerAgent.id,
      });

      // Start the task
      await startTask(task.id);
      const startedTask = await getTaskById(task.id);
      expect(startedTask?.status).toBe("in_progress");

      const cancelled = await cancelTask(task.id, "Cancelled while in progress");

      expect(cancelled).not.toBeNull();
      expect(cancelled?.status).toBe("cancelled");
    });

    test("should not cancel a completed task", async () => {
      const task = await createTaskExtended("Completed task", {
        creatorAgentId: "lead-agent-cancel",
      });

      // Manually mark as completed via SQL
      await getDbClient().run(
        "UPDATE agent_tasks SET status = 'completed', finishedAt = ? WHERE id = ?",
        [new Date().toISOString(), task.id],
      );

      const completedTask = await getTaskById(task.id);
      expect(completedTask?.status).toBe("completed");

      const result = await cancelTask(task.id, "Try to cancel completed");
      expect(result).toBeNull();
    });

    test("should cancel an unassigned task", async () => {
      // Tasks without an agentId have status "unassigned" — still cancellable
      const task = await createTaskExtended("Unassigned task", {
        creatorAgentId: "lead-agent-cancel",
        // No agentId - so it's unassigned
      });

      expect(task.status).toBe("unassigned");

      const result = await cancelTask(task.id, "Cancel unassigned task");
      expect(result).not.toBeNull();
      expect(result!.status).toBe("cancelled");
      expect(result!.failureReason).toContain("Cancel unassigned task");
    });
  });

  describe("getRecentlyCancelledTasksForAgent", () => {
    test("should not return cancelled tasks from other agents", async () => {
      const agentA = "agent-a-isolated";
      const agentB = "agent-b-isolated";

      await createAgent({
        id: agentA,
        name: "Agent A",
        isLead: false,
        status: "idle",
      });
      await createAgent({
        id: agentB,
        name: "Agent B",
        isLead: false,
        status: "idle",
      });

      const taskA = await createTaskExtended("Task for Agent A", {
        creatorAgentId: "lead-agent-cancel",
        agentId: agentA,
      });
      const taskB = await createTaskExtended("Task for Agent B", {
        creatorAgentId: "lead-agent-cancel",
        agentId: agentB,
      });

      await cancelTask(taskA.id, "Cancelled A");
      await cancelTask(taskB.id, "Cancelled B");

      const cancelledForA = await getRecentlyCancelledTasksForAgent(agentA);
      const taskIdsA = cancelledForA.map((t) => t.id);
      expect(taskIdsA).toContain(taskA.id);
      expect(taskIdsA).not.toContain(taskB.id);
    });
  });
});
