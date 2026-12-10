import { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { rm } from "node:fs/promises";
import * as db from "../be/db";
import { upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import type { ScheduleFiredEvent } from "../extensions/contract";
import * as scheduleTask from "../scheduler/schedule-task";
import {
  dispatchManualSchedule,
  executeSchedule,
  runScheduleNow,
  startScheduler,
  stopScheduler,
} from "../scheduler/scheduler";
import * as scripts from "../scripts-runtime/loader";
import { workflowEventBus } from "../workflows/event-bus";
import { ExecutorRegistry } from "../workflows/executors/registry";

const dbPath = `./test-scheduler-occurrence-${crypto.randomUUID()}.sqlite`;
const createTask = scheduleTask.createStandaloneScheduleTask;
const scriptSuccess: scripts.RunScriptOutput = {
  result: undefined,
  stdout: "",
  stderr: "",
  exitCode: 0,
  durationMs: 0,
  truncated: { stdout: false, stderr: false },
};
let dispatch: ReturnType<typeof spyOn<typeof scheduleTask, "createStandaloneScheduleTask">>;
let scriptDispatch: ReturnType<typeof spyOn<typeof scripts, "runScript">>;
const templateGlobals = globalThis as typeof globalThis & { __testMigrationTemplate?: Uint8Array };
let savedTemplate: Uint8Array | undefined;
const fired: ScheduleFiredEvent[] = [];
const onFired = (event: unknown) => fired.push(event as ScheduleFiredEvent);

beforeAll(async () => {
  // A real file lets an independent connection verify the claim is committed.
  savedTemplate = templateGlobals.__testMigrationTemplate;
  if (savedTemplate) await Bun.write(dbPath, savedTemplate);
  delete templateGlobals.__testMigrationTemplate;
  db.initDb(dbPath);
  setScriptEmbeddingProviderForTests({
    name: "test/noop",
    dimensions: 1,
    async embed() {
      return null;
    },
    async embedBatch(texts) {
      return texts.map(() => null);
    },
  });
  await upsertScriptByName({
    name: "scheduler-occurrence-fixture",
    scope: "global",
    source: "export default async () => null;",
    description: "Scheduler test fixture",
    intent: "test",
    signatureJson: "{}",
    agentId: "schedule",
    typeChecked: true,
  });
});
beforeEach(async () => {
  await db.getDbClient().run("DELETE FROM scheduled_tasks");
  dispatch = spyOn(scheduleTask, "createStandaloneScheduleTask");
  scriptDispatch = spyOn(scripts, "runScript").mockResolvedValue(scriptSuccess);
  fired.length = 0;
  workflowEventBus.on("schedule.fired", onFired);
});
afterEach(() => {
  workflowEventBus.off("schedule.fired", onFired);
  stopScheduler();
  dispatch.mockRestore();
  scriptDispatch.mockRestore();
});
afterAll(async () => {
  setScriptEmbeddingProviderForTests(null);
  db.closeDb();
  templateGlobals.__testMigrationTemplate = savedTemplate;
  for (const suffix of ["", "-wal", "-shm"]) await rm(dbPath + suffix, { force: true });
});

function dueSchedule(scheduleType: "recurring" | "one_time" = "recurring", script = false) {
  return db.createScheduledTask({
    name: crypto.randomUUID(),
    taskTemplate: "Run the scheduled task",
    intervalMs: 60_000,
    scheduleType,
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
    ...(script
      ? ({ targetType: "script", scriptName: "scheduler-occurrence-fixture" } as const)
      : {}),
  });
}

async function tasksFor(scheduleId: string) {
  return db
    .getDbClient()
    .query<{ tags: string }>("SELECT tags FROM agent_tasks WHERE scheduleId = ?", [scheduleId]);
}

async function waitUntil(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for scheduler");
    await Bun.sleep(5);
  }
}

test.each([
  "recurring",
  "one_time",
] as const)("%s: concurrent recovery and polling dispatch exactly once after committing the claim", async (scheduleType) => {
  const schedule = await dueSchedule(scheduleType);
  dispatch.mockImplementation(async (snapshot, tags) => {
    const observer = new Database(dbPath, { readonly: true });
    try {
      const row = observer
        .query<{ nextRunAt: string | null; lastRunAt: string }, []>(
          "SELECT nextRunAt, lastRunAt FROM scheduled_tasks",
        )
        .get()!;
      expect(row.nextRunAt).not.toBe(schedule.nextRunAt);
      expect(row.lastRunAt).toBeTruthy();
    } finally {
      observer.close();
    }
    return createTask(snapshot, tags);
  });
  await Promise.all([executeSchedule(schedule, ["recovered"]), executeSchedule(schedule)]);
  await executeSchedule(schedule);
  expect(dispatch).toHaveBeenCalledTimes(1);
  const tasks = await tasksFor(schedule.id);
  expect(tasks).toHaveLength(1);
  expect(JSON.parse(tasks[0]!.tags)).toContain("recovered");
  const current = (await db.getScheduledTaskById(schedule.id))!;
  expect(current.enabled).toBe(scheduleType === "recurring");
  expect(current.nextRunAt).not.toBe(schedule.nextRunAt);
});

test("a rescheduled or disabled snapshot loses its claim", async () => {
  const schedule = await dueSchedule();
  await db.updateScheduledTask(schedule.id, {
    nextRunAt: new Date(Date.now() + 120_000).toISOString(),
  });
  await executeSchedule(schedule);
  const updated = (await db.getScheduledTaskById(schedule.id))!;
  await db.updateScheduledTask(schedule.id, { enabled: false });
  await executeSchedule(updated);
  expect(dispatch).not.toHaveBeenCalled();
});

test("schedule advancement failure prevents dispatch and leaves the claim uncommitted", async () => {
  const schedule = await dueSchedule();
  await db.getDbClient().run(`CREATE TRIGGER fail_schedule_advance
    BEFORE UPDATE OF lastRunAt ON scheduled_tasks
    BEGIN SELECT RAISE(ABORT, 'injected advancement failure'); END`);
  try {
    await executeSchedule(schedule);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await tasksFor(schedule.id)).toHaveLength(0);
    const failed = (await db.getScheduledTaskById(schedule.id))!;
    expect(failed.lastRunAt).toBeUndefined();
    expect(failed.consecutiveErrors).toBe(1);
    expect(failed.lastErrorMessage).toBe("injected advancement failure");
  } finally {
    await db.getDbClient().run("DROP TRIGGER fail_schedule_advance");
  }

  await executeSchedule((await db.getScheduledTaskById(schedule.id))!);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(await tasksFor(schedule.id)).toHaveLength(1);
});

test("a manual one-time fire consumes the occurrence before a timer can dispatch it", async () => {
  const schedule = await dueSchedule("one_time", true);
  const release = Promise.withResolvers<void>();
  scriptDispatch.mockImplementationOnce(async () => {
    await release.promise;
    return scriptSuccess;
  });
  const manual = runScheduleNow(schedule.id);
  try {
    await waitUntil(() => scriptDispatch.mock.calls.length === 1);
    await executeSchedule(schedule);
  } finally {
    release.resolve();
    await manual;
  }
  expect(scriptDispatch).toHaveBeenCalledTimes(1);
  expect((await db.getScheduledTaskById(schedule.id))?.enabled).toBe(false);
});

test("a failed manual one-time fire records its error and stays consumed", async () => {
  const schedule = await dueSchedule("one_time", true);
  scriptDispatch.mockRejectedValueOnce(new Error("script failed after starting"));
  await expect(runScheduleNow(schedule.id)).rejects.toThrow("script failed after starting");
  await executeSchedule(schedule);
  expect(scriptDispatch).toHaveBeenCalledTimes(1);
  expect(await db.getScheduledTaskById(schedule.id)).toMatchObject({
    enabled: false,
    consecutiveErrors: 1,
    lastErrorMessage: "script failed after starting",
  });
});

test("concurrent manual runs remain independent of the scheduled occurrence", async () => {
  const schedule = await dueSchedule();
  await Promise.all([runScheduleNow(schedule.id), runScheduleNow(schedule.id)]);
  const manualTasks = await tasksFor(schedule.id);
  expect(manualTasks).toHaveLength(2);
  for (const task of manualTasks) expect(JSON.parse(task.tags)).toContain("manual-run");
  expect((await db.getScheduledTaskById(schedule.id))?.nextRunAt).toBe(schedule.nextRunAt);

  await executeSchedule(schedule);
  expect(await tasksFor(schedule.id)).toHaveLength(3);
  expect((await db.getScheduledTaskById(schedule.id))?.nextRunAt).not.toBe(schedule.nextRunAt);
});

test.each([
  "recurring",
  "one_time",
] as const)("%s: failure after an external side effect consumes the occurrence and records the error once", async (scheduleType) => {
  const schedule = await dueSchedule(scheduleType, true);
  let effects = 0;
  scriptDispatch.mockImplementation(async () => {
    effects++;
    throw new Error("target failed after its side effect");
  });
  await Promise.all([executeSchedule(schedule), executeSchedule(schedule, ["recovered"])]);
  await executeSchedule(schedule);
  expect(scriptDispatch).toHaveBeenCalledTimes(1);
  expect(effects).toBe(1);
  const current = (await db.getScheduledTaskById(schedule.id))!;
  expect(current.consecutiveErrors).toBe(1);
  expect(current.lastErrorMessage).toBe("target failed after its side effect");
  expect(current.lastErrorAt).toBeDefined();
  expect(current.lastRunAt).toBeDefined();
  expect(current.enabled).toBe(scheduleType === "recurring");
  if (scheduleType === "recurring") {
    expect(new Date(current.nextRunAt!).getTime()).toBeGreaterThan(Date.now() + 50_000);
  } else expect(current.nextRunAt).toBeUndefined();
});

test("successful recovery clears errors and repeated failures still auto-disable", async () => {
  const schedule = await dueSchedule();
  const failing = (await db.updateScheduledTask(schedule.id, {
    consecutiveErrors: 4,
    lastErrorAt: new Date().toISOString(),
    lastErrorMessage: "prior error",
  }))!;
  dispatch.mockRejectedValueOnce(new Error("fifth error"));
  await executeSchedule(failing, ["recovered"]);
  const disabled = (await db.getScheduledTaskById(schedule.id))!;
  expect(disabled.consecutiveErrors).toBe(5);
  expect(disabled.enabled).toBe(false);
  const reenabled = (await db.updateScheduledTask(schedule.id, {
    enabled: true,
    nextRunAt: schedule.nextRunAt,
  }))!;
  dispatch.mockImplementation(createTask);
  await executeSchedule(reenabled, ["recovered"]);
  const succeeded = (await db.getScheduledTaskById(schedule.id))!;
  expect(succeeded.consecutiveErrors).toBe(0);
  expect(succeeded.lastErrorAt).toBeUndefined();
  expect(succeeded.lastErrorMessage).toBeUndefined();
});

test("a slow failed dispatch cannot overwrite a newer occurrence", async () => {
  const schedule = await dueSchedule("recurring", true);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  scriptDispatch.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    throw new Error("old occurrence failed");
  });
  const first = executeSchedule(schedule);
  try {
    await started.promise;
    const next = (await db.getScheduledTaskById(schedule.id))!;
    await executeSchedule(next);
    const succeeded = await db.getScheduledTaskById(schedule.id);
    release.resolve();
    await first;
    expect(await db.getScheduledTaskById(schedule.id)).toEqual(succeeded);
  } finally {
    release.resolve();
    await first;
  }
});

test("recovery rejects a snapshot claimed while its due read was pending", async () => {
  const schedule = await dueSchedule();
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const getDue = db.getDueScheduledTasks;
  const due = spyOn(db, "getDueScheduledTasks").mockImplementationOnce(async () => {
    const snapshot = await getDue();
    captured.resolve();
    await release.promise;
    return snapshot;
  });
  try {
    startScheduler(new ExecutorRegistry(), 60_000);
    await captured.promise;
    await executeSchedule(schedule);
    const claimed = await db.getScheduledTaskById(schedule.id);
    release.resolve();
    // The second read is normal polling, after recovery consumed its stale list.
    await waitUntil(() => due.mock.calls.length >= 2);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await tasksFor(schedule.id)).toHaveLength(1);
    expect(await db.getScheduledTaskById(schedule.id)).toEqual(claimed);
  } finally {
    release.resolve();
    stopScheduler();
    due.mockRestore();
  }
});

test("startup waits for recovery before installing a poller, including repeated start calls", async () => {
  await dueSchedule("recurring", true);
  const release = Promise.withResolvers<void>();
  scriptDispatch.mockImplementation(async () => {
    await release.promise;
    return scriptSuccess;
  });
  const timers = spyOn(globalThis, "setInterval");
  const registry = new ExecutorRegistry();
  try {
    startScheduler(registry, 5);
    await waitUntil(() => scriptDispatch.mock.calls.length === 1);
    startScheduler(registry, 5);
    await Bun.sleep(25);
    expect(timers.mock.calls.filter((call) => call[1] === 5)).toHaveLength(0);
    release.resolve();
    await waitUntil(() => timers.mock.calls.some((call) => call[1] === 5));
    await Bun.sleep(25);
    expect(timers.mock.calls.filter((call) => call[1] === 5)).toHaveLength(1);
    expect(scriptDispatch).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    stopScheduler();
    timers.mockRestore();
  }
});

test("a rejected recovery still starts polling", async () => {
  await dueSchedule();
  const due = spyOn(db, "getDueScheduledTasks").mockRejectedValueOnce(
    new Error("recovery read failed"),
  );
  try {
    startScheduler(new ExecutorRegistry(), 5);
    await waitUntil(() => dispatch.mock.calls.length === 1 && due.mock.calls.length >= 3);
    expect(dispatch).toHaveBeenCalledTimes(1);
  } finally {
    stopScheduler();
    due.mockRestore();
  }
});

test.each([
  ["recovery after stop", "recovery", false],
  ["polling after stop", "polling", false],
  ["recovery after stop and restart", "recovery", true],
  ["polling after stop and restart", "polling", true],
] as const)("%s leaves the rest of the old batch due", async (_label, phase, restart) => {
  const first = await dueSchedule("one_time", true);
  const second = await dueSchedule("one_time", true);
  const batchFinished = Promise.withResolvers<void>();
  const snapshot = [first, second];
  // Observe both exhaustion and early exit without waiting on a timer.
  Object.assign(snapshot, {
    *[Symbol.iterator]() {
      try {
        yield* snapshot.values();
      } finally {
        batchFinished.resolve();
      }
    },
  });

  const release = Promise.withResolvers<void>();
  scriptDispatch.mockImplementationOnce(async () => {
    await release.promise;
    return scriptSuccess;
  });
  const getDue = db.getDueScheduledTasks;
  const due = spyOn(db, "getDueScheduledTasks");
  if (phase === "polling") due.mockResolvedValueOnce([]);
  due.mockResolvedValueOnce(snapshot);

  const restartReading = Promise.withResolvers<void>();
  const releaseRestart = Promise.withResolvers<void>();
  const timers = spyOn(globalThis, "setInterval");
  try {
    startScheduler(new ExecutorRegistry(), 60_000);
    await waitUntil(() => scriptDispatch.mock.calls.length === 1);
    stopScheduler();

    if (restart) {
      // Hold the new recovery read so that any second claim must come from the old batch.
      due.mockImplementationOnce(async () => {
        restartReading.resolve();
        await releaseRestart.promise;
        return getDue();
      });
      startScheduler(new ExecutorRegistry(), 60_001);
      await restartReading.promise;
    }

    release.resolve();
    await batchFinished.promise;
    expect(scriptDispatch).toHaveBeenCalledTimes(1);
    expect((await db.getScheduledTaskById(first.id))?.enabled).toBe(false);
    expect(await db.getScheduledTaskById(second.id)).toEqual(second);
    expect(timers.mock.calls.filter((call) => call[1] === 60_000)).toHaveLength(
      phase === "polling" ? 1 : 0,
    );

    if (restart) {
      releaseRestart.resolve();
      // The new timer is installed only after recovery consumes the second occurrence.
      await waitUntil(() => timers.mock.calls.some((call) => call[1] === 60_001));
      expect(scriptDispatch).toHaveBeenCalledTimes(2);
      expect((await db.getScheduledTaskById(second.id))?.enabled).toBe(false);
    }
  } finally {
    stopScheduler();
    release.resolve();
    releaseRestart.resolve();
    due.mockRestore();
    timers.mockRestore();
  }
});

test("a claimed occurrence announces schedule.fired once, without args, params or template", async () => {
  const schedule = await db.createScheduledTask({
    name: crypto.randomUUID(),
    taskTemplate: "Post {{secret}}",
    params: { secret: "param-value" },
    intervalMs: 60_000,
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
    tags: ["daily"],
  });
  await Promise.all([executeSchedule(schedule), executeSchedule(schedule)]);
  const [task] = await db
    .getDbClient()
    .query<{ id: string }>("SELECT id FROM agent_tasks WHERE scheduleId = ?", [schedule.id]);
  expect(fired).toEqual([
    {
      schedule: expect.objectContaining({
        id: schedule.id,
        name: schedule.name,
        scheduleType: "recurring",
        targetType: "agent-task",
        intervalMs: 60_000,
        tags: ["daily"],
      }),
      trigger: "timer",
      scheduledFor: schedule.nextRunAt,
      firedAt: expect.any(String),
      fireId: `${schedule.id}:${schedule.nextRunAt}`,
      outcome: "dispatched",
      taskId: task!.id,
    },
  ]);
  expect(JSON.stringify(fired)).not.toMatch(/param-value|secret|taskTemplate/);
});

test("schedule.fired reports catch-up failures and manual runs, and skips defer-task wake-ups", async () => {
  const failing = await dueSchedule("recurring", true);
  scriptDispatch.mockRejectedValueOnce(new Error("script blew up"));
  await executeSchedule(failing, ["recovered"]);
  expect(fired).toEqual([
    expect.objectContaining({
      schedule: expect.objectContaining({
        targetType: "script",
        scriptName: "scheduler-occurrence-fixture",
      }),
      trigger: "catch-up",
      outcome: "failed",
      error: "The script target failed to dispatch.",
    }),
  ]);

  fired.length = 0;
  const manual = await dueSchedule("recurring", true);
  await runScheduleNow(manual.id);
  expect(fired).toEqual([expect.objectContaining({ trigger: "manual", outcome: "dispatched" })]);
  expect(fired[0]).not.toHaveProperty("scheduledFor", expect.anything());
  expect(fired[0]!.fireId).toMatch(new RegExp(`^${manual.id}:manual:[0-9a-f-]{36}$`));

  fired.length = 0;
  const wakeUp = await db.createScheduledTask({
    name: crypto.randomUUID(),
    taskTemplate: "Continue the deferred task",
    taskType: "deferred",
    scheduleType: "one_time",
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
  });
  await executeSchedule(wakeUp);
  expect(await tasksFor(wakeUp.id)).toHaveLength(1);
  expect(fired).toEqual([]);
});

test("concurrent run-now calls in one millisecond get distinct fireIds", async () => {
  const schedule = await dueSchedule("recurring");
  setSystemTime(new Date("2026-12-10T10:00:00.000Z"));
  try {
    await Promise.all([dispatchManualSchedule(schedule), dispatchManualSchedule(schedule)]);
  } finally {
    setSystemTime();
  }
  expect(await tasksFor(schedule.id)).toHaveLength(2);
  expect(fired.map((event) => event.firedAt)).toEqual([
    "2026-12-10T10:00:00.000Z",
    "2026-12-10T10:00:00.000Z",
  ]);
  expect(new Set(fired.map((event) => event.fireId)).size).toBe(2);
});

test.each([
  "script",
  "agent-task",
] as const)("%s: a failed fire publishes a fixed error and keeps the detail on the schedule", async (targetType) => {
  const schedule = await db.createScheduledTask({
    name: crypto.randomUUID(),
    taskTemplate: "Post {{secret}}",
    params: { secret: "param-value" },
    intervalMs: 60_000,
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
    ...(targetType === "script"
      ? ({ targetType: "script", scriptName: "scheduler-occurrence-fixture" } as const)
      : {}),
  });
  const detail = new Error("stderr: could not post param-value");
  if (targetType === "script") scriptDispatch.mockRejectedValueOnce(detail);
  else dispatch.mockRejectedValueOnce(detail);
  await executeSchedule(schedule);
  expect(fired).toEqual([
    expect.objectContaining({
      outcome: "failed",
      error: `The ${targetType} target failed to dispatch.`,
    }),
  ]);
  expect(JSON.stringify(fired)).not.toContain("param-value");
  expect((await db.getScheduledTaskById(schedule.id))?.lastErrorMessage).toBe(detail.message);
});
