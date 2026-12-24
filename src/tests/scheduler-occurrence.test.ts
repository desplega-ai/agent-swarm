import { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { rm } from "node:fs/promises";
import { TooManyScriptRunsError } from "@desplega/extensions/runtime-operations";
import { z } from "zod";
import * as db from "../be/db";
import {
  type InstallExtensionArgs,
  installExtension,
  listExtensionRuns,
} from "../be/extensions/db";
import { validateBundle } from "../be/extensions/validate";
import { upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import type { ScheduleFiredEvent } from "../extensions/contract";
import { enableExtension, stopExtensionRuntime } from "../extensions/lifecycle";
import * as scheduleTask from "../scheduler/schedule-task";
import {
  dispatchManualSchedule,
  executeSchedule,
  runScheduleNow,
  ScheduleFireBlockedError,
  startScheduler,
  stopScheduler,
} from "../scheduler/scheduler";
import * as scripts from "../scripts-runtime/loader";
import { workflowEventBus } from "../workflows/event-bus";
import { BaseExecutor, type ExecutorResult } from "../workflows/executors/base";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { markLegacyInstallation } from "./fixtures/extensions/load";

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
/** The scheduler's MAX_CONCURRENT_FIRES. */
const FIRE_BOUND = 5;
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

test("a fire that an extension's run limit refuses never counts toward auto-disable", async () => {
  const schedule = await dueSchedule();
  const failing = (await db.updateScheduledTask(schedule.id, {
    consecutiveErrors: 4,
    lastErrorAt: new Date().toISOString(),
    lastErrorMessage: "prior error",
  }))!;
  dispatch.mockRejectedValueOnce(
    new TooManyScriptRunsError("Too many runs: an extension may have at most 8 script runs"),
  );
  await executeSchedule(failing);
  const after = (await db.getScheduledTaskById(schedule.id))!;
  expect(after.enabled).toBe(true);
  expect(after.consecutiveErrors).toBe(4);
  // The cause of the real failures stays: the refusal is in the fire's script_runs row.
  expect(after.lastErrorMessage).toBe("prior error");

  // With no real failure, the operator sees why the fire did nothing.
  const clean = (await db.updateScheduledTask(schedule.id, {
    consecutiveErrors: 0,
    nextRunAt: failing.nextRunAt,
  }))!;
  dispatch.mockRejectedValueOnce(
    new TooManyScriptRunsError("Too many runs: an extension may have at most 8 script runs"),
  );
  await executeSchedule(clean);
  const refused = (await db.getScheduledTaskById(schedule.id))!;
  expect(refused.consecutiveErrors).toBe(0);
  expect(refused.lastErrorMessage).toContain("at most 8 script runs");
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

test("startup waits for the recovery read before installing a poller, including repeated start calls", async () => {
  await dueSchedule("recurring", true);
  const release = Promise.withResolvers<void>();
  const getDue = db.getDueScheduledTasks;
  const due = spyOn(db, "getDueScheduledTasks").mockImplementationOnce(async () => {
    await release.promise;
    return getDue();
  });
  const timers = spyOn(globalThis, "setInterval");
  const registry = new ExecutorRegistry();
  try {
    startScheduler(registry, 5);
    await waitUntil(() => due.mock.calls.length === 1);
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
    due.mockRestore();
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
] as const)("%s leaves the schedules past the fire bound due", async (_label, phase, restart) => {
  const running = await Promise.all(
    Array.from({ length: FIRE_BOUND }, () => dueSchedule("one_time", true)),
  );
  const waiting = await dueSchedule("one_time", true);
  const batchFinished = Promise.withResolvers<void>();
  const snapshot = [...running, waiting];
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
  scriptDispatch.mockImplementation(async () => {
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
    await waitUntil(() => scriptDispatch.mock.calls.length === FIRE_BOUND);
    await Bun.sleep(25);
    expect(scriptDispatch).toHaveBeenCalledTimes(FIRE_BOUND);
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
    expect(scriptDispatch).toHaveBeenCalledTimes(FIRE_BOUND);
    for (const { id } of running) {
      expect((await db.getScheduledTaskById(id))?.enabled).toBe(false);
    }
    expect(await db.getScheduledTaskById(waiting.id)).toEqual(waiting);
    expect(timers.mock.calls.filter((call) => call[1] === 60_000)).toHaveLength(
      phase === "polling" ? 1 : 0,
    );

    if (restart) {
      releaseRestart.resolve();
      await waitUntil(() => scriptDispatch.mock.calls.length > FIRE_BOUND);
      expect(scriptDispatch).toHaveBeenCalledTimes(FIRE_BOUND + 1);
      expect((await db.getScheduledTaskById(waiting.id))?.enabled).toBe(false);
    }
  } finally {
    stopScheduler();
    release.resolve();
    releaseRestart.resolve();
    due.mockRestore();
    timers.mockRestore();
  }
});

/** A workflow node that runs until the test releases it, as a long script node does. */
class GateExecutor extends BaseExecutor {
  readonly type = "gate";
  readonly mode = "instant" as const;
  readonly configSchema = z.object({});
  readonly outputSchema = z.object({});
  entered = 0;
  readonly release = Promise.withResolvers<void>();

  protected async execute(): Promise<ExecutorResult> {
    this.entered++;
    await this.release.promise;
    return { status: "success", output: {} };
  }
}

function gateRegistry() {
  const gate = new GateExecutor({ db, eventBus: workflowEventBus, interpolate: (text) => text });
  const registry = new ExecutorRegistry();
  registry.register(gate);
  return { gate, registry };
}

/** A due schedule whose workflow stops at the gate, as its target or through a trigger binding. */
async function dueGateSchedule(target: "workflow" | "binding", intervalMs = 60_000) {
  const definition = { nodes: [{ id: "slow", type: "gate", config: {} }] };
  const name = crypto.randomUUID();
  // Due before every dueSchedule(), so the poller reaches it first.
  const due = { name, intervalMs, nextRunAt: new Date(Date.now() - 120_000).toISOString() };
  if (target === "workflow") {
    const workflow = await db.createWorkflow({ name, definition });
    const schedule = await db.createScheduledTask({
      ...due,
      targetType: "workflow",
      workflowId: workflow.id,
    });
    return { schedule, workflow };
  }
  const schedule = await db.createScheduledTask({ ...due, taskTemplate: "Never created" });
  const triggers = [{ type: "schedule" as const, scheduleId: schedule.id }];
  return { schedule, workflow: await db.createWorkflow({ name, definition, triggers }) };
}

test.each([
  ["recovery", "workflow"],
  ["polling", "workflow"],
  ["polling", "binding"],
] as const)("%s: a slow workflow (%s) does not hold another due schedule", async (phase, target) => {
  const { gate, registry } = gateRegistry();
  const { schedule: slow, workflow } = await dueGateSchedule(target);
  const other = await dueSchedule();
  const due = spyOn(db, "getDueScheduledTasks");
  if (phase === "polling") due.mockResolvedValueOnce([]);
  try {
    startScheduler(registry, 60_000);
    await waitUntil(() => gate.entered === 1);
    await waitUntil(() => dispatch.mock.calls.length === 1);
    expect(dispatch.mock.calls[0]![0].id).toBe(other.id);
    gate.release.resolve();
    await waitUntil(() => fired.some((event) => event.schedule.id === slow.id));
    const [run, ...rest] = await db.listWorkflowRuns(workflow.id);
    expect(run?.status).toBe("completed");
    expect(rest).toHaveLength(0);
  } finally {
    gate.release.resolve();
    stopScheduler();
    due.mockRestore();
  }
});

test("a slow schedule due again overlaps neither its own run nor, after a restart, the claimed one", async () => {
  const { gate, registry } = gateRegistry();
  const { schedule, workflow } = await dueGateSchedule("workflow", 1);
  const due = spyOn(db, "getDueScheduledTasks");
  const polls = async (count: number) => {
    const target = due.mock.calls.length + count;
    await waitUntil(() => due.mock.calls.length >= target);
  };
  try {
    startScheduler(registry, 5);
    await waitUntil(() => gate.entered === 1);
    await polls(3);
    expect((await db.getDueScheduledTasks()).map((row) => row.id)).toEqual([schedule.id]);
    stopScheduler();
    startScheduler(registry, 5);
    await polls(3);
    expect(gate.entered).toBe(1);
    expect(await db.listWorkflowRuns(workflow.id)).toHaveLength(1);

    // The claimed run ends as its own fire, and only then does the next occurrence start.
    gate.release.resolve();
    await waitUntil(() => gate.entered >= 2);
    expect(fired[0]).toMatchObject({ outcome: "dispatched", scheduledFor: schedule.nextRunAt });
  } finally {
    gate.release.resolve();
    stopScheduler();
    due.mockRestore();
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

describe("pre.schedule.fire with a real extension", () => {
  // Modes by schedule tag, so every test drives one installed and enabled extension.
  const VETO_HOOKS = `
import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.schedule.fire", async (event) => {
    const tags = event.schedule.tags;
    if (tags.includes("pause")) await new Promise((resolve) => setTimeout(resolve, 300));
    if (tags.includes("veto")) return block(\`no fires today: \${event.trigger} \${event.fireId}\`);
    if (tags.includes("throw")) throw new Error("veto probe throws");
    if (tags.includes("slow")) await new Promise((resolve) => setTimeout(resolve, 3_000));
    if (tags.includes("modify")) return { action: "modify", data: {} as never };
  });
};

export default extension;
`;
  let extensionId = "";
  let extensionAgentId = "";

  beforeAll(async () => {
    const bundle: InstallExtensionArgs = {
      manifest: {
        name: "schedule-veto-probe",
        description: "Blocks schedule fires by tag",
        version: "1.0.0",
        runtime: "api",
        assets: { hooks: "hooks.ts" },
      },
      files: { "hooks.ts": VETO_HOOKS },
    };
    const validation = await validateBundle(bundle);
    if (!validation.ok) throw new Error(validation.diagnostics.join("\n"));
    const installed = await installExtension(bundle);
    // A legacy installation (from before migration 463): it owns schedules through its agent.
    await markLegacyInstallation(installed.extension.id);
    const enabled = await enableExtension(installed.extension.id);
    extensionId = enabled.id;
    extensionAgentId = enabled.agentId!;
  });
  afterAll(async () => {
    await stopExtensionRuntime();
  });

  const HOUR = 3_600_000;
  function taggedSchedule(
    tags: string[],
    opts: { scheduleType?: "recurring" | "one_time"; createdByAgentId?: string } = {},
  ) {
    return db.createScheduledTask({
      name: `veto-${crypto.randomUUID()}`,
      taskTemplate: "Run the scheduled task",
      intervalMs: HOUR,
      scheduleType: opts.scheduleType ?? "recurring",
      nextRunAt: new Date(Date.now() - 60_000).toISOString(),
      tags,
      createdByAgentId: opts.createdByAgentId,
    });
  }
  async function runsFor(scheduleName: string) {
    return (await listExtensionRuns(extensionId)).filter((run) =>
      run.subject?.includes(scheduleName),
    );
  }

  test("timer veto consumes the occurrence on cadence, with no dispatch, lastRunAt or error", async () => {
    const schedule = await taggedSchedule(["veto"]);
    await executeSchedule(schedule);

    expect(dispatch).not.toHaveBeenCalled();
    expect(await tasksFor(schedule.id)).toHaveLength(0);
    const after = (await db.getScheduledTaskById(schedule.id))!;
    expect(after).toMatchObject({ enabled: true, consecutiveErrors: 0 });
    expect(after.lastRunAt ?? null).toBeNull();
    expect(after.lastErrorMessage ?? null).toBeNull();
    // Next run is the cadence (interval from the missed slot or now), not an error backoff.
    expect(new Date(after.nextRunAt!).getTime()).toBeGreaterThan(Date.now() + HOUR - 5_000);

    const fireId = `${schedule.id}:${schedule.nextRunAt}`;
    expect(fired).toEqual([
      expect.objectContaining({
        trigger: "timer",
        scheduledFor: schedule.nextRunAt,
        fireId,
        outcome: "blocked",
        blockedBy: { id: extensionId, name: "schedule-veto-probe" },
        reason: `no fires today: timer ${fireId}`,
      }),
    ]);
    expect(fired[0]).not.toHaveProperty("taskId");
    expect(await runsFor(schedule.name)).toEqual([
      expect.objectContaining({
        event: "pre.schedule.fire",
        action: "block",
        subject: `schedule ${schedule.name}: timer`,
      }),
    ]);
  });

  test("repeated vetoes never back off or auto-disable, and the next allowed run dispatches", async () => {
    const schedule = await taggedSchedule(["veto"]);
    for (let fire = 0; fire < 6; fire++) {
      await db.updateScheduledTask(schedule.id, {
        nextRunAt: new Date(Date.now() - 60_000 * (fire + 1)).toISOString(),
      });
      const [due] = (await db.getDueScheduledTasks()).filter((row) => row.id === schedule.id);
      await executeSchedule(due!);
    }
    let after = (await db.getScheduledTaskById(schedule.id))!;
    expect(after).toMatchObject({ enabled: true, consecutiveErrors: 0 });
    expect(fired.map((event) => event.outcome)).toEqual(Array(6).fill("blocked"));
    // Not due again until the next slot: a poll right now claims nothing and asks nobody.
    expect((await db.getDueScheduledTasks()).some((row) => row.id === schedule.id)).toBe(false);

    // Lift the veto (the hook keys on the tag) and make the next occurrence due.
    fired.length = 0;
    await db.updateScheduledTask(schedule.id, {
      tags: ["daily"],
      nextRunAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const [due] = (await db.getDueScheduledTasks()).filter((row) => row.id === schedule.id);
    await executeSchedule(due!);
    after = (await db.getScheduledTaskById(schedule.id))!;
    expect(await tasksFor(schedule.id)).toHaveLength(1);
    expect(after.lastRunAt).toBeTruthy();
    expect(fired).toEqual([expect.objectContaining({ trigger: "timer", outcome: "dispatched" })]);
  });

  test("a vetoed one-time timer fire disables the schedule; a catch-up veto says catch-up", async () => {
    const once = await taggedSchedule(["veto"], { scheduleType: "one_time" });
    await executeSchedule(once);
    const after = (await db.getScheduledTaskById(once.id))!;
    expect(after).toMatchObject({ enabled: false, consecutiveErrors: 0 });
    expect(after.lastRunAt ?? null).toBeNull();
    expect(await tasksFor(once.id)).toHaveLength(0);

    const recurring = await taggedSchedule(["veto"]);
    await executeSchedule(recurring, ["recovered"]);
    expect(fired.map((event) => [event.trigger, event.outcome])).toEqual([
      ["timer", "blocked"],
      ["catch-up", "blocked"],
    ]);
    expect(await tasksFor(recurring.id)).toHaveLength(0);
  });

  async function nextPoll(id: string, extraTags: string[]) {
    const [due] = (await db.getDueScheduledTasks()).filter((row) => row.id === id);
    expect(due).toBeDefined();
    await executeSchedule(due!, extraTags);
  }

  // The poller judges its due-list snapshot. A tag edit after the read (or while
  // the hook awaits) must not let that stale verdict claim the edited row.
  test.each([
    ["timer", [] as string[]],
    ["catch-up", ["recovered"]],
  ])("%s: a stale verdict is dropped at claim and the next poll judges the edit", async (_trigger, extraTags) => {
    // Edit adds `veto` after an allow-snapshot: no dispatch now, the next poll blocks.
    const allowed = await taggedSchedule([], { scheduleType: "one_time" });
    await db.updateScheduledTask(allowed.id, { tags: ["veto"] });
    await executeSchedule(allowed, extraTags);
    expect(await tasksFor(allowed.id)).toHaveLength(0);
    expect(await db.getScheduledTaskById(allowed.id)).toMatchObject({
      enabled: true,
      nextRunAt: allowed.nextRunAt,
    });
    await nextPoll(allowed.id, extraTags);
    expect(await tasksFor(allowed.id)).toHaveLength(0);
    expect((await db.getScheduledTaskById(allowed.id))?.enabled).toBe(false);

    // Edit removes `veto` after a block-snapshot: nothing consumed now, the next poll dispatches.
    const blocked = await taggedSchedule(["veto"], { scheduleType: "one_time" });
    await db.updateScheduledTask(blocked.id, { tags: [] });
    await executeSchedule(blocked, extraTags);
    expect(await db.getScheduledTaskById(blocked.id)).toMatchObject({
      enabled: true,
      nextRunAt: blocked.nextRunAt,
    });
    await nextPoll(blocked.id, extraTags);
    expect(await tasksFor(blocked.id)).toHaveLength(1);
    expect((await db.getScheduledTaskById(blocked.id))?.enabled).toBe(false);

    expect(fired.map((event) => [event.schedule.id, event.outcome])).toEqual([
      [allowed.id, "blocked"],
      [blocked.id, "dispatched"],
    ]);
  });

  test.each([
    ["adds", ["pause"], ["pause", "veto"], 0],
    ["removes", ["pause", "veto"], ["pause"], 1],
  ] as const)("a tag edit that %s veto while the hook awaits drops the verdict", async (_edit, before, after, tasks) => {
    const schedule = await taggedSchedule([...before], { scheduleType: "one_time" });
    const run = executeSchedule(schedule);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await db.updateScheduledTask(schedule.id, { tags: [...after] });
    await run;
    expect(await tasksFor(schedule.id)).toHaveLength(0);
    expect(fired).toEqual([]);
    expect(await db.getScheduledTaskById(schedule.id)).toMatchObject({
      enabled: true,
      nextRunAt: schedule.nextRunAt,
    });

    await nextPoll(schedule.id, []);
    expect(await tasksFor(schedule.id)).toHaveLength(tasks);
    expect(fired.map((event) => event.outcome)).toEqual([tasks ? "dispatched" : "blocked"]);
    expect((await db.getScheduledTaskById(schedule.id))?.enabled).toBe(false);
  });

  test("an edit outside the hook inputs keeps the verdict", async () => {
    const schedule = await taggedSchedule(["pause"]);
    const run = executeSchedule(schedule);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await db.updateScheduledTask(schedule.id, { taskTemplate: "Run the edited task" });
    await run;
    expect(await tasksFor(schedule.id)).toHaveLength(1);
  });

  test("an allowed fire dispatches as before and logs a continue run", async () => {
    const schedule = await taggedSchedule(["daily"]);
    await executeSchedule(schedule);
    expect(await tasksFor(schedule.id)).toHaveLength(1);
    expect(fired).toEqual([expect.objectContaining({ outcome: "dispatched" })]);
    expect(await runsFor(schedule.name)).toEqual([
      expect.objectContaining({ event: "pre.schedule.fire", action: "continue" }),
    ]);
  });

  test("fails open: a throw, a modify and a handler past 2 s all dispatch and log the failure", async () => {
    for (const mode of ["throw", "modify", "slow"]) {
      fired.length = 0;
      const schedule = await taggedSchedule([mode]);
      const started = Date.now();
      await executeSchedule(schedule);
      if (mode === "slow") expect(Date.now() - started).toBeLessThan(2_900);
      expect(await tasksFor(schedule.id)).toHaveLength(1);
      expect(fired).toEqual([expect.objectContaining({ outcome: "dispatched" })]);
      expect((await runsFor(schedule.name)).map((run) => run.action)).toEqual([
        mode === "slow" ? "timeout" : "error",
      ]);
    }
  }, 10_000);

  test("the extension that owns a schedule is not asked about its own fire", async () => {
    const schedule = await taggedSchedule(["veto"], { createdByAgentId: extensionAgentId });
    await executeSchedule(schedule);
    expect(await tasksFor(schedule.id)).toHaveLength(1);
    expect(await runsFor(schedule.name)).toEqual([]);
  });

  test("run-now veto throws before dispatch; recurring stays untouched, one-time is consumed", async () => {
    const recurring = await taggedSchedule(["veto"]);
    const error = await dispatchManualSchedule(recurring).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ScheduleFireBlockedError);
    expect((error as Error).message).toStartWith(
      `Extension "schedule-veto-probe" blocked schedule "${recurring.name}": no fires today: manual`,
    );
    expect(dispatch).not.toHaveBeenCalled();
    const unchanged = (await db.getScheduledTaskById(recurring.id))!;
    expect(unchanged).toMatchObject({
      enabled: true,
      nextRunAt: recurring.nextRunAt,
      consecutiveErrors: 0,
    });
    expect(unchanged.lastRunAt ?? null).toBeNull();
    expect(fired).toEqual([
      expect.objectContaining({
        trigger: "manual",
        outcome: "blocked",
        fireId: expect.any(String),
      }),
    ]);
    expect(fired[0]!.fireId).toMatch(new RegExp(`^${recurring.id}:manual:[0-9a-f-]{36}$`));
    expect(fired[0]!.reason).toContain(fired[0]!.fireId);

    // runScheduleNow (the MCP tool's path) surfaces the same block.
    await expect(runScheduleNow(recurring.id)).rejects.toBeInstanceOf(ScheduleFireBlockedError);

    fired.length = 0;
    const once = await taggedSchedule(["veto"], { scheduleType: "one_time" });
    await expect(dispatchManualSchedule(once)).rejects.toBeInstanceOf(ScheduleFireBlockedError);
    expect((await db.getScheduledTaskById(once.id))?.enabled).toBe(false);
    expect(fired).toEqual([
      expect.objectContaining({
        trigger: "manual",
        outcome: "blocked",
        fireId: `${once.id}:${once.nextRunAt}`,
      }),
    ]);
    expect(await tasksFor(once.id)).toHaveLength(0);
  });
});
