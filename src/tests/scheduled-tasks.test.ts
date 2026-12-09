import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createUser,
  deleteScheduledTask,
  getDbClient,
  getDueScheduledTasks,
  getScheduledTaskById,
  getTaskById,
  initDb,
  updateScheduledTask,
} from "../be/db";
import { calculateNextRun, runScheduleNow } from "../scheduler";

const TEST_DB_PATH = "./test-scheduled-tasks.sqlite";

describe("Scheduled Tasks Integration", () => {
  let testAgent: { id: string; name: string };

  beforeAll(async () => {
    // Clean up any existing test database
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }

    // Initialize test database
    initDb(TEST_DB_PATH);

    // Create a test agent
    testAgent = await createAgent({
      name: "Test Schedule Agent",
      isLead: false,
      status: "idle",
    });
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

  describe("Scheduled Task CRUD Operations", () => {
    test("should update scheduled task", async () => {
      const schedule = await createScheduledTask({
        name: "test-update-schedule",
        intervalMs: 60000,
        taskTemplate: "Original task",
        enabled: true,
      });

      const updated = await updateScheduledTask(schedule.id, {
        taskTemplate: "Updated task",
        priority: 80,
        enabled: false,
      });

      expect(updated).not.toBeNull();
      expect(updated?.taskTemplate).toBe("Updated task");
      expect(updated?.priority).toBe(80);
      expect(updated?.enabled).toBe(false);
    });

    test("should delete scheduled task", async () => {
      const schedule = await createScheduledTask({
        name: "test-delete-schedule",
        intervalMs: 60000,
        taskTemplate: "Task to delete",
      });

      const deleted = await deleteScheduledTask(schedule.id);
      expect(deleted).toBe(true);

      const retrieved = await getScheduledTaskById(schedule.id);
      expect(retrieved).toBeNull();
    });
  });

  describe("runScheduleNow (Manual Trigger)", () => {
    test("should create a task when schedule is run manually", async () => {
      const schedule = await createScheduledTask({
        name: "test-manual-run-1",
        cronExpression: "0 9 * * *",
        taskTemplate: "Manual trigger test task",
        taskType: "test",
        tags: ["test", "manual"],
        priority: 75,
        createdByAgentId: testAgent.id,
        enabled: true,
      });

      // Get task count before
      const tasksBefore = (await getDbClient().get(
        "SELECT COUNT(*) as count FROM agent_tasks",
      )) as {
        count: number;
      };

      await runScheduleNow(schedule.id);

      // Get task count after
      const tasksAfter = (await getDbClient().get("SELECT COUNT(*) as count FROM agent_tasks")) as {
        count: number;
      };

      expect(tasksAfter.count).toBe(tasksBefore.count + 1);

      // Verify the created task has correct properties
      const createdTask = (await getDbClient().get(
        "SELECT * FROM agent_tasks WHERE task = ? ORDER BY createdAt DESC LIMIT 1",
        [schedule.taskTemplate!],
      )) as {
        id: string;
        taskType: string;
        tags: string;
        priority: number;
      };

      expect(createdTask).toBeDefined();
      expect(createdTask.taskType).toBe("test");
      expect(createdTask.priority).toBe(75);
      const tags = JSON.parse(createdTask.tags);
      expect(tags).toContain("scheduled");
      expect(tags).toContain("manual-run");
      expect(tags).toContain(`schedule:${schedule.name}`);
    });

    test("should update lastRunAt but NOT nextRunAt on manual run", async () => {
      const schedule = await createScheduledTask({
        name: "test-manual-run-2",
        cronExpression: "0 12 * * *", // Noon daily
        taskTemplate: "Manual run preserve nextRunAt",
        enabled: true,
      });

      // Set a known nextRunAt
      const futureDate = new Date("2026-02-01T12:00:00.000Z").toISOString();
      await updateScheduledTask(schedule.id, { nextRunAt: futureDate });

      const beforeRun = await getScheduledTaskById(schedule.id);
      expect(beforeRun?.nextRunAt).toBe(futureDate);
      expect(beforeRun?.lastRunAt).toBeUndefined();

      await runScheduleNow(schedule.id);

      const afterRun = await getScheduledTaskById(schedule.id);

      // nextRunAt should remain unchanged
      expect(afterRun?.nextRunAt).toBe(futureDate);
      // lastRunAt should be set
      expect(afterRun?.lastRunAt).toBeDefined();
    });

    test("fired task inherits the schedule's createdBy as requestedByUserId", async () => {
      const requester = await createUser({
        name: "Schedule Requester",
        email: "sched-req@example.com",
      });
      const schedule = await createScheduledTask({
        name: "test-manual-run-createdby",
        cronExpression: "0 9 * * *",
        taskTemplate: "Task carrying schedule provenance",
        createdByAgentId: testAgent.id,
        createdBy: requester.id,
        enabled: true,
      });

      await runScheduleNow(schedule.id);

      const createdTask = (await getDbClient().get(
        "SELECT id FROM agent_tasks WHERE task = ? ORDER BY createdAt DESC LIMIT 1",
        [schedule.taskTemplate!],
      )) as { id: string };
      const task = await getTaskById(createdTask.id);
      expect(task?.requestedByUserId).toBe(requester.id);
    });

    test("fired task has no requestedByUserId when the schedule's createdBy is unset (first-ever schedules)", async () => {
      const schedule = await createScheduledTask({
        name: "test-manual-run-no-createdby",
        cronExpression: "0 9 * * *",
        taskTemplate: "Task with no schedule provenance",
        createdByAgentId: testAgent.id,
        enabled: true,
      });

      await runScheduleNow(schedule.id);

      const createdTask = (await getDbClient().get(
        "SELECT id FROM agent_tasks WHERE task = ? ORDER BY createdAt DESC LIMIT 1",
        [schedule.taskTemplate!],
      )) as { id: string };
      const task = await getTaskById(createdTask.id);
      expect(task?.requestedByUserId ?? null).toBeNull();
    });

    test("should throw error for disabled schedule", async () => {
      const schedule = await createScheduledTask({
        name: "test-manual-disabled",
        intervalMs: 60000,
        taskTemplate: "Disabled schedule task",
        enabled: false,
      });

      await expect(runScheduleNow(schedule.id)).rejects.toThrow("disabled");
    });

    test("should create task with target agent when specified", async () => {
      const targetAgent = await createAgent({
        name: "Target Agent",
        isLead: false,
        status: "idle",
      });

      const schedule = await createScheduledTask({
        name: "test-manual-with-target",
        intervalMs: 60000,
        taskTemplate: "Task for specific agent",
        targetAgentId: targetAgent.id,
        enabled: true,
      });

      await runScheduleNow(schedule.id);

      // Find the created task
      const createdTask = (await getDbClient().get(
        "SELECT *, routing_reason AS routingReason, routing_source AS routingSource FROM agent_tasks WHERE task = ? ORDER BY createdAt DESC LIMIT 1",
        [schedule.taskTemplate!],
      )) as { agentId: string; routingReason: string; routingSource: string; status: string };

      expect(createdTask).toBeDefined();
      expect(createdTask.agentId).toBe(targetAgent.id);
      expect(createdTask.routingReason).toBe("human_pinned");
      expect(createdTask.routingSource).toBe("engine_default");
      expect(createdTask.status).toBe("pending"); // Should be pending when assigned to agent
    });

    test("should create unassigned task when no target agent specified", async () => {
      const schedule = await createScheduledTask({
        name: "test-manual-no-target",
        intervalMs: 60000,
        taskTemplate: "Task for pool",
        enabled: true,
      });

      await runScheduleNow(schedule.id);

      // Find the created task
      const createdTask = (await getDbClient().get(
        "SELECT *, routing_reason AS routingReason, routing_source AS routingSource FROM agent_tasks WHERE task = ? ORDER BY createdAt DESC LIMIT 1",
        [schedule.taskTemplate!],
      )) as {
        agentId: string | null;
        routingReason: string | null;
        routingSource: string | null;
        status: string;
      };

      expect(createdTask).toBeDefined();
      expect(createdTask.agentId).toBeNull();
      expect(createdTask.routingReason).toBeNull();
      expect(createdTask.routingSource).toBeNull();
      expect(createdTask.status).toBe("unassigned");
    });
  });

  describe("calculateNextRun", () => {
    test("should calculate next run for cron expression", async () => {
      const schedule = await createScheduledTask({
        name: "test-calc-cron",
        cronExpression: "0 9 * * *", // Daily at 9 AM
        taskTemplate: "Test task",
        timezone: "UTC",
      });

      const fromDate = new Date("2026-01-15T08:00:00Z");
      const nextRun = calculateNextRun(schedule, fromDate);

      // Should be 9 AM on the same day
      expect(nextRun).toBe("2026-01-15T09:00:00.000Z");
    });

    test("should calculate next run for interval", async () => {
      const schedule = await createScheduledTask({
        name: "test-calc-interval",
        intervalMs: 3600000, // 1 hour
        taskTemplate: "Test task",
      });

      const fromDate = new Date("2026-01-15T08:00:00Z");
      const nextRun = calculateNextRun(schedule, fromDate);

      // Should be 1 hour later
      expect(nextRun).toBe("2026-01-15T09:00:00.000Z");
    });
  });

  describe("Multiple Manual Runs", () => {
    test("should allow multiple consecutive manual runs", async () => {
      const schedule = await createScheduledTask({
        name: "test-multiple-runs",
        intervalMs: 60000,
        taskTemplate: "Multiple run test",
        enabled: true,
      });

      await runScheduleNow(schedule.id);
      const firstRunSchedule = await getScheduledTaskById(schedule.id);
      const firstRunAt = firstRunSchedule?.lastRunAt;

      // Small delay to ensure different timestamps
      await new Promise((resolve) => setTimeout(resolve, 10));

      await runScheduleNow(schedule.id);
      const secondRunSchedule = await getScheduledTaskById(schedule.id);
      const secondRunAt = secondRunSchedule?.lastRunAt;

      expect(firstRunAt).toBeDefined();
      expect(secondRunAt).toBeDefined();
      expect(secondRunAt).not.toBe(firstRunAt);

      // Count tasks created
      const tasks = (await getDbClient().get(
        "SELECT COUNT(*) as count FROM agent_tasks WHERE task = ?",
        ["Multiple run test"],
      )) as { count: number };

      expect(tasks.count).toBe(2);
    });
  });

  describe("One-Time Schedules", () => {
    test("offset-bearing one-time schedules are due at the same UTC instant", async () => {
      const dueAt = "2030-01-15T04:00:00.123Z";
      const created = await createScheduledTask({
        name: "one-time-runat-positive-offset",
        taskTemplate: "One-time runAt task",
        scheduleType: "one_time",
        nextRunAt: "2030-01-15T12:00:00.123+08:00",
        createdByAgentId: testAgent.id,
      });
      const edited = await createScheduledTask({
        name: "one-time-runat-negative-offset",
        taskTemplate: "One-time runAt task",
        scheduleType: "one_time",
        nextRunAt: dueAt,
        createdByAgentId: testAgent.id,
      });
      expect(edited.scheduleType).toBe("one_time");
      expect(edited.nextRunAt).toBe(dueAt);
      await updateScheduledTask(edited.id, { nextRunAt: "2030-01-14T23:00:00.123-05:00" });

      const dueIds = async () => (await getDueScheduledTasks()).map(({ id }) => id);
      try {
        setSystemTime(new Date(Date.parse(dueAt) - 1));
        expect(await dueIds()).not.toContain(created.id);
        expect(await dueIds()).not.toContain(edited.id);
        setSystemTime(new Date(dueAt));
        expect(await dueIds()).toEqual(expect.arrayContaining([created.id, edited.id]));
      } finally {
        setSystemTime();
      }
    });

    test("executing one-time schedule auto-disables it", async () => {
      const schedule = await createScheduledTask({
        name: "one-time-exec-test",
        taskTemplate: "Execute and disable",
        scheduleType: "one_time",
        nextRunAt: new Date(Date.now() - 1000).toISOString(), // due now
        createdByAgentId: testAgent.id,
      });

      // Run it manually
      await runScheduleNow(schedule.id);

      const updated = await getScheduledTaskById(schedule.id);
      expect(updated).not.toBeNull();
      expect(updated!.enabled).toBe(false);
      expect(updated!.lastRunAt).toBeDefined();
      expect(updated!.nextRunAt).toBeUndefined();
    });
  });
});
