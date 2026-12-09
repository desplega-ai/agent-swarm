import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { closeDb, completeTask, createScheduledTask, createTaskExtended, initDb } from "../be/db";
import { createTrackerSync, getTrackerSync, updateTrackerSync } from "../be/db-queries/tracker";
import { getStorage } from "../be/storage";
import { initJiraOutboundSync, teardownJiraOutboundSync } from "../jira/outbound";
import {
  createStandaloneScheduleTask,
  prepareStandaloneScheduleTask,
} from "../scheduler/schedule-task";
import { workflowEventBus } from "../workflows/event-bus";

const TEST_DB_PATH = "./test-jira-outbound-sync.sqlite";

// Capture every jiraFetch call so we can assert on path/body shape and emoji
// rendering without hitting the network.
const mockJiraFetch = mock(
  () =>
    Promise.resolve(
      new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    ) as Promise<Response>,
);

mock.module("../jira/client", () => ({
  jiraFetch: mockJiraFetch,
  // The outbound module only imports `jiraFetch`; stub the others for
  // robustness in case the module surface grows.
  getJiraAccessToken: () => Promise.resolve("test-token"),
  getJiraCloudId: () => Promise.resolve("test-cloud-id"),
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

describe("Jira Outbound Sync", () => {
  beforeEach(() => {
    mockJiraFetch.mockClear();
    initJiraOutboundSync();
  });

  afterEach(() => {
    teardownJiraOutboundSync();
  });

  test("init/teardown is idempotent — double init/teardown does not double-fire", async () => {
    // Already inited in beforeEach, init again — should be no-op.
    initJiraOutboundSync();

    await createTrackerSync({
      provider: "jira",
      entityType: "task",
      swarmId: "jira-out-idempotent",
      externalId: "10001",
      externalIdentifier: "KAN-1",
      syncDirection: "bidirectional",
    });

    workflowEventBus.emit("task.cancelled", { taskId: "jira-out-idempotent" });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Should be exactly 1 call, not 2 — proving init didn't re-subscribe.
    expect(mockJiraFetch).toHaveBeenCalledTimes(1);
  });

  test("task.created posts plaintext comment with rocket emoji + summary", async () => {
    await createTrackerSync({
      provider: "jira",
      entityType: "task",
      swarmId: "jira-out-created",
      externalId: "10002",
      externalIdentifier: "KAN-2",
      syncDirection: "bidirectional",
    });

    workflowEventBus.emit("task.created", {
      taskId: "jira-out-created",
      task: "Investigate flaky test",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mockJiraFetch).toHaveBeenCalledTimes(1);
    const [path, init] = mockJiraFetch.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/rest/api/2/issue/KAN-2/comment");
    expect(init.method).toBe("POST");
    const parsed = JSON.parse(init.body as string) as { body: string };
    expect(parsed.body).toBe("🚀 Swarm task started: Investigate flaky test");
    // Guard against shortcode regression — Jira REST v2 plaintext does not
    // expand `:rocket:` style.
    expect(parsed.body).not.toContain(":rocket:");
  });

  test("flips lastSyncOrigin → 'swarm' on successful post", async () => {
    await createTrackerSync({
      provider: "jira",
      entityType: "task",
      swarmId: "jira-out-origin-flip",
      externalId: "10008",
      externalIdentifier: "KAN-8",
      syncDirection: "bidirectional",
    });

    workflowEventBus.emit("task.completed", {
      taskId: "jira-out-origin-flip",
      output: "ok",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const updated = await getTrackerSync("jira", "task", "jira-out-origin-flip");
    expect(updated?.lastSyncOrigin).toBe("swarm");
  });

  test("no-op when no tracker_sync row exists for the task, or the task deferred", async () => {
    workflowEventBus.emit("task.completed", {
      taskId: "jira-out-no-sync-row",
      output: "phantom",
    });
    // A deferral posts nothing; its wake-up takes the row and posts the answer.
    const deferring = await createTaskExtended("check the deploy later", { source: "jira" });
    await createTrackerSync({
      provider: "jira",
      entityType: "task",
      swarmId: deferring.id,
      externalId: "10042",
      externalIdentifier: "KAN-42",
      syncDirection: "bidirectional",
    });
    await completeTask(deferring.id, "Checking back today at 18:38", {
      addTags: ["deferred"],
      deferredAt: new Date().toISOString(),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Only the deferring task's own "started" comment may land.
    const bodies = mockJiraFetch.mock.calls.map((call) =>
      String(((call as unknown[])[1] as { body?: string } | undefined)?.body),
    );
    expect(bodies.filter((body) => !body.includes("Swarm task started"))).toEqual([]);

    // The wake-up takes the row: no "started" comment with its private note, one answer.
    const schedule = await createScheduledTask({
      name: `jira-deferred-wake-${deferring.id}`,
      scheduleType: "one_time",
      taskTemplate: "Private note: re-run the smoke checks, then answer",
      taskType: "deferred",
      parentTaskId: deferring.id,
      nextRunAt: new Date().toISOString(),
    });
    // The scheduler's own path: hooks outside, insert inside the transaction.
    const prepared = await prepareStandaloneScheduleTask(schedule);
    const wake = await getStorage().transaction(async () =>
      createStandaloneScheduleTask(schedule, [], prepared),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    await completeTask(wake.id, "The deploy is live.");
    await new Promise((resolve) => setTimeout(resolve, 10));

    const kan42 = mockJiraFetch.mock.calls
      .filter((call) => String((call as unknown[])[0]).includes("KAN-42"))
      .map((call) => String(((call as unknown[])[1] as { body?: string } | undefined)?.body));
    expect(kan42.some((body) => body.includes("Private note"))).toBe(false);
    expect(kan42.filter((body) => body.includes("The deploy is live."))).toHaveLength(1);
  });

  test("loop prevention: skips when lastSyncOrigin='external' within 5s", async () => {
    const sync = await createTrackerSync({
      provider: "jira",
      entityType: "task",
      swarmId: "jira-out-loop",
      externalId: "10009",
      externalIdentifier: "KAN-9",
      syncDirection: "bidirectional",
    });
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "external",
      lastSyncedAt: new Date().toISOString(),
    });

    workflowEventBus.emit("task.completed", {
      taskId: "jira-out-loop",
      output: "should-skip",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mockJiraFetch).not.toHaveBeenCalled();
  });

  test("allows sync when lastSyncOrigin='external' but older than 5s", async () => {
    const sync = await createTrackerSync({
      provider: "jira",
      entityType: "task",
      swarmId: "jira-out-loop-old",
      externalId: "10010",
      externalIdentifier: "KAN-10",
      syncDirection: "bidirectional",
    });
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "external",
      lastSyncedAt: new Date(Date.now() - 10_000).toISOString(),
    });

    workflowEventBus.emit("task.completed", {
      taskId: "jira-out-loop-old",
      output: "should-fire",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mockJiraFetch).toHaveBeenCalledTimes(1);
  });

  test("does NOT flip lastSyncOrigin on HTTP error from Jira", async () => {
    const sync = await createTrackerSync({
      provider: "jira",
      entityType: "task",
      swarmId: "jira-out-error",
      externalId: "10013",
      externalIdentifier: "KAN-13",
      syncDirection: "bidirectional",
    });
    await updateTrackerSync(sync.id, {
      lastSyncOrigin: "external",
      lastSyncedAt: new Date(Date.now() - 10_000).toISOString(), // outside loop window
    });

    mockJiraFetch.mockImplementationOnce(
      () => Promise.resolve(new Response("forbidden", { status: 403 })) as Promise<Response>,
    );

    workflowEventBus.emit("task.cancelled", { taskId: "jira-out-error" });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mockJiraFetch).toHaveBeenCalledTimes(1);
    const after = await getTrackerSync("jira", "task", "jira-out-error");
    // Origin should remain 'external' — we did not write swarm-origin on failed POST.
    expect(after?.lastSyncOrigin).toBe("external");
  });
});
