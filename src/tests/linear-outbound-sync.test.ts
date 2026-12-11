import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, completeTask, createScheduledTask, createTaskExtended, initDb } from "../be/db";
import { createTrackerSync, getTrackerSync, updateTrackerSync } from "../be/db-queries/tracker";
import { getStorage } from "../be/storage";
import { upsertTaskUiSpec } from "../be/task-ui-spec";
import {
  formatLinearOutcomeBody,
  initLinearOutboundSync,
  LINEAR_BODY_MAX,
  teardownLinearOutboundSync,
} from "../linear/outbound";
import { shownElicitations, taskSessionMap } from "../linear/sync";
import {
  createStandaloneScheduleTask,
  prepareStandaloneScheduleTask,
} from "../scheduler/schedule-task";
import { workflowEventBus } from "../workflows/event-bus";
import { waitUntil } from "./workflow-wait";

const TEST_DB_PATH = "./test-linear-outbound-sync.sqlite";

// Mock the Linear client module
const mockCreateComment = mock(() => Promise.resolve({ success: true }));

mock.module("../linear/client", () => ({
  getLinearClient: () => ({
    createComment: mockCreateComment,
  }),
  resetLinearClient: () => {},
}));

// Mock the AgentSession helpers in linear/sync so we can assert which activity type
// the outbound handlers post (`action` vs `thought` vs `response`/`error`).
const mockPostAgentSessionThought = mock(() => Promise.resolve());
const mockPostAgentSessionAction = mock(() => Promise.resolve());
const mockEndAgentSession = mock(() => Promise.resolve());

mock.module("../linear/sync", () => ({
  postAgentSessionThought: mockPostAgentSessionThought,
  postAgentSessionAction: mockPostAgentSessionAction,
  endAgentSession: mockEndAgentSession,
  addAgentSessionExternalUrls: () => Promise.resolve(true),
  updateAgentSessionPlan: () => Promise.resolve(),
  forgetShownElicitation: () => Promise.resolve(),
  pendingSessionRequests: () => Promise.resolve([]),
  postNextElicitation: () => Promise.resolve(),
  sessionTasks: (sessionId: string) =>
    [...taskSessionMap].filter(([, mapped]) => mapped === sessionId).map(([id]) => id),
  joinSession: async (taskId: string, sessionId: string) => {
    taskSessionMap.set(taskId, sessionId);
  },
  sessionForTask: async (taskId: string) => taskSessionMap.get(taskId),
  forgetSessionTasks: async (sessionId: string) => {
    for (const [taskId, mapped] of taskSessionMap) {
      if (mapped === sessionId) taskSessionMap.delete(taskId);
    }
  },
  shownElicitations,
  taskSessionMap,
}));

beforeAll(() => {
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
});

// The bus fires outbound handlers without awaiting them, so each test waits on a real
// effect instead of a clock. task.progress and task.created post before their first
// await, so their calls are already recorded when emit returns.

/** The task.completed/failed handlers end by writing lastSyncOrigin "swarm" to the row. */
async function waitForSwarmSync(swarmId: string): Promise<void> {
  await waitUntil(
    async () => (await getTrackerSync("linear", "task", swarmId))?.lastSyncOrigin === "swarm",
    () => `tracker_sync for ${swarmId} never reached lastSyncOrigin "swarm"`,
  );
}

/**
 * An absence has nothing to poll. Emit a mapped sentinel task after the case under test:
 * its handler runs the same awaits, started later, so once its sync write lands the earlier
 * handler is past every point where it could have commented. Returns the sentinel issue id.
 */
async function emitSentinelAndWait(): Promise<string> {
  const swarmId = `outbound-sentinel-${crypto.randomUUID()}`;
  const externalId = `LIN-${swarmId}`;
  await createTrackerSync({
    provider: "linear",
    entityType: "task",
    swarmId,
    externalId,
    syncDirection: "bidirectional",
  });
  workflowEventBus.emit("task.completed", { taskId: swarmId, output: "sentinel" });
  await waitForSwarmSync(swarmId);
  return externalId;
}

function commentedIssueIds(): string[] {
  return mockCreateComment.mock.calls.map(
    (call) => ((call as unknown[])[0] as { issueId: string }).issueId,
  );
}

describe("Linear Outbound Sync", () => {
  beforeEach(() => {
    mockCreateComment.mockClear();
    mockPostAgentSessionThought.mockClear();
    mockPostAgentSessionAction.mockClear();
    mockEndAgentSession.mockClear();
    taskSessionMap.clear();
    initLinearOutboundSync();
  });

  afterEach(() => {
    teardownLinearOutboundSync();
    taskSessionMap.clear();
  });

  test("task.completed posts comment to Linear when mapping exists", async () => {
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: "outbound-task-completed",
      externalId: "LIN-OUT-COMPLETED",
      externalIdentifier: "ENG-200",
      syncDirection: "bidirectional",
    });

    workflowEventBus.emit("task.completed", {
      taskId: "outbound-task-completed",
      output: "All done!",
    });

    await waitForSwarmSync("outbound-task-completed");

    expect(mockCreateComment).toHaveBeenCalledTimes(1);
    const callArgs = mockCreateComment.mock.calls[0] as unknown[];
    const arg = callArgs[0] as { issueId: string; body: string };
    expect(arg.issueId).toBe("LIN-OUT-COMPLETED");
    // The output is the whole comment: no boilerplate, no collapsed `+++` section.
    expect(arg.body).toBe("All done!");

    // Verify sync record updated
    const updated = await getTrackerSync("linear", "task", "outbound-task-completed");
    expect(updated!.lastSyncOrigin).toBe("swarm");
  });

  test("task.completed appends the card text when the task has a stored uiSpec", async () => {
    process.env.UI_SPEC_ENABLED = "true";
    try {
      const task = await createTaskExtended("Linear card", { source: "mcp" });
      await upsertTaskUiSpec(task.id, {
        spec: { root: "c", elements: {} },
        fallbackText: "*Weekly deploys*\nDeploys: 1,284",
      });
      await createTrackerSync({
        provider: "linear",
        entityType: "task",
        swarmId: task.id,
        externalId: "LIN-OUT-UI-SPEC",
        externalIdentifier: "ENG-210",
        syncDirection: "bidirectional",
      });

      workflowEventBus.emit("task.completed", { taskId: task.id, output: "All done!" });
      await waitForSwarmSync(task.id);

      expect(mockCreateComment).toHaveBeenCalledTimes(1);
      const arg = (mockCreateComment.mock.calls[0] as unknown[])[0] as { body: string };
      expect(arg.body).toBe("All done!\n\n*Weekly deploys*\nDeploys: 1,284");
    } finally {
      delete process.env.UI_SPEC_ENABLED;
    }
  });

  test("task.failed posts failure comment to Linear", async () => {
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: "outbound-task-failed",
      externalId: "LIN-OUT-FAILED",
      syncDirection: "bidirectional",
    });

    workflowEventBus.emit("task.failed", {
      taskId: "outbound-task-failed",
      failureReason: "Build error in module X",
    });

    await waitForSwarmSync("outbound-task-failed");

    expect(mockCreateComment).toHaveBeenCalledTimes(1);
    const callArgs = mockCreateComment.mock.calls[0] as unknown[];
    const arg = callArgs[0] as { issueId: string; body: string };
    expect(arg.issueId).toBe("LIN-OUT-FAILED");
    expect(arg.body).toBe("Task failed.\n\nBuild error in module X");
  });

  test("task.completed with an AgentSession posts ONE response activity carrying the full output", async () => {
    const taskId = "outbound-session-completed";
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: taskId,
      externalId: "LIN-OUT-SESSION-COMPLETED",
      syncDirection: "bidirectional",
    });
    taskSessionMap.set(taskId, "session-completed");
    // Longer than the old 2000-char cut, shorter than the Linear body cap.
    const output = `## Answer\n\n${"x".repeat(5000)}`;

    workflowEventBus.emit("task.completed", { taskId, output });
    await waitForSwarmSync(taskId);

    expect(mockEndAgentSession).toHaveBeenCalledTimes(1);
    expect(mockEndAgentSession.mock.calls[0] as unknown[]).toEqual([
      "session-completed",
      output,
      "response",
    ]);
    expect(mockCreateComment).not.toHaveBeenCalled();
    expect(taskSessionMap.has(taskId)).toBe(false);
  });

  test("task.failed with an AgentSession posts ONE error activity with the plain reason", async () => {
    const taskId = "outbound-session-failed";
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: taskId,
      externalId: "LIN-OUT-SESSION-FAILED",
      syncDirection: "bidirectional",
    });
    taskSessionMap.set(taskId, "session-failed");

    workflowEventBus.emit("task.failed", { taskId, failureReason: "tsc:check failed" });
    await waitForSwarmSync(taskId);

    expect(mockEndAgentSession).toHaveBeenCalledTimes(1);
    expect(mockEndAgentSession.mock.calls[0] as unknown[]).toEqual([
      "session-failed",
      "Task failed.\n\ntsc:check failed",
      "error",
    ]);
    expect(mockCreateComment).not.toHaveBeenCalled();
  });

  test("task.completed with no output still ends the session with a short body", async () => {
    const taskId = "outbound-session-empty";
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: taskId,
      externalId: "LIN-OUT-SESSION-EMPTY",
      syncDirection: "bidirectional",
    });
    taskSessionMap.set(taskId, "session-empty");

    workflowEventBus.emit("task.completed", { taskId, output: "  " });
    await waitForSwarmSync(taskId);

    expect(mockEndAgentSession.mock.calls[0] as unknown[]).toEqual([
      "session-empty",
      "Task completed.",
      "response",
    ]);
    expect(mockCreateComment).not.toHaveBeenCalled();

    const noSessionTaskId = "outbound-no-session-empty";
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: noSessionTaskId,
      externalId: "LIN-OUT-NO-SESSION-EMPTY",
      syncDirection: "bidirectional",
    });

    workflowEventBus.emit("task.completed", { taskId: noSessionTaskId });
    await waitForSwarmSync(noSessionTaskId);

    expect(mockCreateComment).toHaveBeenCalledTimes(1);
    expect((mockCreateComment.mock.calls[0] as unknown[])[0]).toEqual({
      issueId: "LIN-OUT-NO-SESSION-EMPTY",
      body: "Task completed.",
    });
    expect((await getTrackerSync("linear", "task", noSessionTaskId))!.lastSyncOrigin).toBe("swarm");
  });

  describe("formatLinearOutcomeBody", () => {
    const savedDashboard = process.env.SWARM_DASHBOARD_URL;
    const savedApp = process.env.APP_URL;

    afterEach(() => {
      if (savedDashboard === undefined) delete process.env.SWARM_DASHBOARD_URL;
      else process.env.SWARM_DASHBOARD_URL = savedDashboard;
      if (savedApp === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = savedApp;
    });

    test("caps oversized text with a visible note linking the swarm task", () => {
      delete process.env.SWARM_DASHBOARD_URL;
      process.env.APP_URL = "https://swarm.example.com/";
      const text = "b".repeat(LINEAR_BODY_MAX + 500);

      const body = formatLinearOutcomeBody(text, "task-123");

      expect(body.length).toBeLessThanOrEqual(LINEAR_BODY_MAX);
      expect(body.startsWith("b".repeat(1000))).toBe(true);
      expect(body).toContain(`of ${text.length} characters`);
      expect(body.endsWith("Full text: https://swarm.example.com/tasks/task-123_")).toBe(true);
      expect(body).not.toContain("+++");
    });
  });

  test("no-op when no tracker_sync mapping exists, or the task deferred", async () => {
    workflowEventBus.emit("task.completed", {
      taskId: "nonexistent-task-id",
      output: "done",
    });

    // A deferral posts nothing; its wake-up takes the mapping and posts the answer.
    const deferring = await createTaskExtended("check the deploy later", { source: "linear" });
    const sync = await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: deferring.id,
      externalId: "LIN-OUT-DEFERRED",
      syncDirection: "bidirectional",
    });
    await completeTask(deferring.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });

    const sentinel = await emitSentinelAndWait();

    expect(commentedIssueIds()).toEqual([sentinel]);

    const wake = await createStandaloneScheduleTask(
      await createScheduledTask({
        name: `linear-deferred-wake-${deferring.id}`,
        scheduleType: "one_time",
        taskTemplate: "Deliver the result",
        taskType: "deferred",
        parentTaskId: deferring.id,
        nextRunAt: new Date().toISOString(),
      }),
    );
    expect((await getTrackerSync("linear", "task", wake.id))?.id).toBe(sync.id);
    await completeTask(wake.id, "The deploy is live.");
    await waitForSwarmSync(wake.id);
    expect(mockCreateComment.mock.calls.at(-1)).toEqual([
      { issueId: "LIN-OUT-DEFERRED", body: "The deploy is live." },
    ]);

    // With an AgentSession, the wake-up carries it and the answer closes it once.
    const inSession = await createTaskExtended("check the deploy later", { source: "linear" });
    await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: inSession.id,
      externalId: "LIN-OUT-DEFERRED-SESSION",
      syncDirection: "bidirectional",
    });
    taskSessionMap.set(inSession.id, "session-deferred");
    await completeTask(inSession.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    const sessionSchedule = await createScheduledTask({
      name: `linear-deferred-session-${inSession.id}`,
      scheduleType: "one_time",
      taskTemplate: "Deliver the result",
      taskType: "deferred",
      parentTaskId: inSession.id,
      nextRunAt: new Date().toISOString(),
    });
    const prepared = await prepareStandaloneScheduleTask(sessionSchedule);
    const sessionWake = await getStorage().transaction(async () =>
      createStandaloneScheduleTask(sessionSchedule, [], prepared),
    );
    await waitUntil(
      () => taskSessionMap.get(sessionWake.id) === "session-deferred",
      () => "the AgentSession never moved to the wake-up",
    );
    expect(taskSessionMap.has(inSession.id)).toBe(false);
    expect(mockEndAgentSession).not.toHaveBeenCalled();

    await completeTask(sessionWake.id, "The deploy is live.");
    await waitForSwarmSync(sessionWake.id);
    expect(mockEndAgentSession.mock.calls as unknown[]).toEqual([
      ["session-deferred", "The deploy is live.", "response"],
    ]);
    expect(commentedIssueIds()).not.toContain("LIN-OUT-DEFERRED-SESSION");
    expect(taskSessionMap.has(sessionWake.id)).toBe(false);
  });

  test("loop prevention: skips if lastSyncOrigin is external and recent", async () => {
    const sync = await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: "outbound-task-loop",
      externalId: "LIN-OUT-LOOP",
      syncDirection: "bidirectional",
    });

    // Simulate a recent external sync
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "external",
      lastSyncedAt: new Date().toISOString(),
    });

    workflowEventBus.emit("task.completed", {
      taskId: "outbound-task-loop",
      output: "done",
    });

    const sentinel = await emitSentinelAndWait();

    expect(commentedIssueIds()).toEqual([sentinel]);
  });

  test("allows sync when lastSyncOrigin is external but old", async () => {
    const sync = await createTrackerSync({
      provider: "linear",
      entityType: "task",
      swarmId: "outbound-task-old-external",
      externalId: "LIN-OUT-OLD",
      syncDirection: "bidirectional",
    });

    // Set a lastSyncedAt well in the past (10 seconds ago)
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "external",
      lastSyncedAt: new Date(Date.now() - 10_000).toISOString(),
    });

    workflowEventBus.emit("task.completed", {
      taskId: "outbound-task-old-external",
      output: "done",
    });

    await waitForSwarmSync("outbound-task-old-external");

    expect(mockCreateComment).toHaveBeenCalledTimes(1);
  });

  test("task.progress posts an action activity with both action AND parameter when sessionId is mapped", async () => {
    const taskId = "outbound-task-progress";
    taskSessionMap.set(taskId, "linear-session-123");

    workflowEventBus.emit("task.progress", {
      taskId,
      progress: "📋 Reviewing task details",
    });

    // Posts as `action` so the update renders as a structured card in Linear's AgentSession
    // panel. Linear's spec requires BOTH `action` AND `parameter` for action-type activities;
    // the original bug was calling postAgentSessionAction with only a single string (parameter
    // undefined), which Linear silently rejected.
    expect(mockPostAgentSessionAction).toHaveBeenCalledTimes(1);
    expect(mockPostAgentSessionThought).not.toHaveBeenCalled();

    const args = mockPostAgentSessionAction.mock.calls[0] as unknown[];
    expect(args[0]).toBe("linear-session-123");
    // Both action label and parameter must be present and non-empty
    expect(typeof args[1]).toBe("string");
    expect((args[1] as string).length).toBeGreaterThan(0);
    expect(typeof args[2]).toBe("string");
    expect((args[2] as string).length).toBeGreaterThan(0);
    // Parameter carries the actual progress text
    expect(args[2] as string).toBe("📋 Reviewing task details");
  });

  test("task.created for Linear-sourced tasks still posts an action activity (with parameter)", async () => {
    const taskId = "outbound-task-created-linear";
    taskSessionMap.set(taskId, "linear-session-created");

    workflowEventBus.emit("task.created", {
      taskId,
      source: "linear",
    });

    expect(mockPostAgentSessionAction).toHaveBeenCalledTimes(1);
    expect(mockPostAgentSessionThought).not.toHaveBeenCalled();

    const args = mockPostAgentSessionAction.mock.calls[0] as unknown[];
    expect(args[0]).toBe("linear-session-created");
    expect(args[1]).toBe("Processing");
    // parameter (3rd positional arg) must be present for `action` activities to be valid
    expect(typeof args[2]).toBe("string");
    expect(args[2] as string).toContain(taskId);
  });
});
