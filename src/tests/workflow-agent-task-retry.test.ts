import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import * as db from "../be/db";
import {
  cancelTask,
  closeDb,
  completeTask,
  createWorkflow,
  failTask,
  getSupersededTasksWithoutResume,
  getTaskById,
  getTaskByWorkflowRunStepId,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
  updateWorkflowRunStep,
} from "../be/db";
import {
  type AgentTask,
  type ExecutorMeta,
  SUPERSEDED_WORKFLOW_TASK_REASON,
  type WorkflowDefinition,
  type WorkflowRunStep,
} from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { workflowEventBus } from "../workflows/event-bus";
import { AgentTaskExecutor } from "../workflows/executors/agent-task";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorResult,
} from "../workflows/executors/base";
import { PropertyMatchExecutor } from "../workflows/executors/property-match";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { recoverIncompleteRuns } from "../workflows/recovery";
import {
  cancelWorkflowRun,
  retryFailedRun,
  setupWorkflowResumeListener,
} from "../workflows/resume";
import { startRetryPoller, stopRetryPoller } from "../workflows/retry-poller";
import { SUPERSEDE_RETRY_POLICY } from "../workflows/task-step-routing";
import { interpolate } from "../workflows/template";

const TEST_DB_PATH = "./test-workflow-agent-task-retry.sqlite";

class NotifyStubExecutor extends BaseExecutor<
  typeof NotifyStubExecutor.schema,
  typeof NotifyStubExecutor.outSchema
> {
  static readonly schema = z.object({ channel: z.string(), template: z.string() });
  static readonly outSchema = z.object({ sent: z.boolean() });

  readonly type = "notify";
  readonly mode = "instant" as const;
  readonly configSchema = NotifyStubExecutor.schema;
  readonly outputSchema = NotifyStubExecutor.outSchema;

  protected async execute(): Promise<ExecutorResult<z.infer<typeof NotifyStubExecutor.outSchema>>> {
    return { status: "success", output: { sent: true } };
  }
}

/** Records `meta.noRunSlotWait` of each attempt. The first attempt fails. */
class SlotProbeExecutor extends BaseExecutor<
  typeof SlotProbeExecutor.schema,
  typeof SlotProbeExecutor.outSchema
> {
  static readonly schema = z.object({});
  static readonly outSchema = z.object({ ok: z.boolean() });

  readonly type = "slot-probe";
  readonly mode = "instant" as const;
  readonly configSchema = SlotProbeExecutor.schema;
  readonly outputSchema = SlotProbeExecutor.outSchema;
  readonly attempts: Array<boolean | undefined> = [];

  protected async execute(
    _config: z.infer<typeof SlotProbeExecutor.schema>,
    _context: Readonly<Record<string, unknown>>,
    meta: ExecutorMeta,
  ): Promise<ExecutorResult<z.infer<typeof SlotProbeExecutor.outSchema>>> {
    this.attempts.push(meta.noRunSlotWait);
    return this.attempts.length === 1
      ? { status: "failed", error: "the first attempt fails" }
      : { status: "success", output: { ok: true } };
  }
}

const deps: ExecutorDependencies = {
  db: db as typeof import("../be/db"),
  eventBus: workflowEventBus,
  interpolate: (template, ctx) => interpolate(template, ctx).result,
};

let registry: ExecutorRegistry;
let slotProbe: SlotProbeExecutor;
let teardownResumeListener: (() => void) | undefined;

beforeAll(() => {
  initDb(TEST_DB_PATH);
  registry = new ExecutorRegistry();
  registry.register(new NotifyStubExecutor(deps));
  registry.register(new AgentTaskExecutor(deps));
  registry.register(new PropertyMatchExecutor(deps));
  slotProbe = new SlotProbeExecutor(deps);
  registry.register(slotProbe);
  teardownResumeListener = setupWorkflowResumeListener(workflowEventBus, registry);
});

afterEach(() => {
  stopRetryPoller();
});

afterAll(async () => {
  // Detach from the process-wide singleton bus (see setupWorkflowResumeListener).
  teardownResumeListener?.();
  stopRetryPoller();
  closeDb();
  await unlink(TEST_DB_PATH).catch(() => {});
  await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
  await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
});

let counter = 0;

/** synthesize (agent-task) → done (notify); `retry` lands on the node itself. */
async function startRun(opts: {
  retry?: WorkflowDefinition["nodes"][number]["retry"];
  checks?: Pick<WorkflowDefinition["nodes"][number], "outputSchema" | "validation">;
  onNodeFailure?: "fail" | "continue";
}): Promise<string> {
  counter++;
  const workflow = await createWorkflow({
    name: `agent-task-retry-${counter}-${Date.now()}`,
    definition: {
      ...(opts.onNodeFailure ? { onNodeFailure: opts.onNodeFailure } : {}),
      nodes: [
        {
          id: "synthesize",
          type: "agent-task",
          config: { template: "Synthesize" },
          ...opts.checks,
          ...(opts.retry ? { retry: opts.retry } : {}),
          next: "done",
        },
        { id: "done", type: "notify", config: { channel: "swarm", template: "done" } },
      ],
    },
  });
  const runId = await startWorkflowExecution(workflow, {}, registry);
  expect((await getWorkflowRun(runId))!.status).toBe("waiting");
  return runId;
}

async function synthesizeStep(runId: string): Promise<WorkflowRunStep> {
  const steps = await getWorkflowRunStepsByRunId(runId);
  return steps.find((s) => s.nodeId === "synthesize")!;
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Wait until a task other than `previous` is bound to the step. */
async function waitForRedrive(stepId: string, previous: AgentTask): Promise<AgentTask> {
  return waitFor(async () => {
    const bound = await getTaskByWorkflowRunStepId(stepId);
    return bound && bound.id !== previous.id ? bound : null;
  }, "redriven task");
}

const RETRY_ONCE = { maxRetries: 1, strategy: "static" as const, baseDelayMs: 0, maxDelayMs: 0 };

describe("agent-task completion checks", () => {
  const outputSchema = { type: "object", properties: { taskOutput: { type: "object" } } };
  const validation = {
    executor: "property-match",
    config: { conditions: [{ field: "synthesize.taskOutput.ok", op: "eq", value: true }] },
    mustPass: true,
  };

  async function finish(runId: string, output: string, recovery = false) {
    const step = await synthesizeStep(runId);
    const task = (await getTaskByWorkflowRunStepId(step.id))!;
    if (recovery) teardownResumeListener?.();
    try {
      await completeTask(task.id, output);
      if (recovery) await recoverIncompleteRuns(registry);
    } finally {
      if (recovery)
        teardownResumeListener = setupWorkflowResumeListener(workflowEventBus, registry);
    }
    return waitFor(async () => {
      const run = await getWorkflowRun(runId);
      return run?.status === "failed" || run?.status === "completed" ? run : null;
    }, "settled run");
  }

  for (const recovery of [false, true]) {
    test(`${recovery ? "recovery" : "live completion"} rejects an invalid taskOutput before routing`, async () => {
      const runId = await startRun({ checks: { outputSchema } });
      const run = await finish(runId, "hello", recovery);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("Output schema validation failed");
      expect(run.context).not.toHaveProperty("synthesize");
      expect((await getWorkflowRunStepsByRunId(runId)).map((s) => s.status)).toEqual(["failed"]);
    });
  }

  test("mandatory validation stops an invalid result", async () => {
    const runId = await startRun({ checks: { validation } });
    const run = await finish(runId, '{"ok":false}');
    expect(run.status).toBe("failed");
    expect((await synthesizeStep(runId)).error).toContain("Validation failed (mustPass)");
    expect(await getWorkflowRunStepsByRunId(runId)).toHaveLength(1);
  });

  test("a validator that cannot run names its own error on the step", async () => {
    const broken = { ...validation, config: { match: { ok: true } } };
    const runId = await startRun({
      checks: { validation: { ...broken, retry: { ...RETRY_ONCE, maxRetries: 0 } } },
    });
    const run = await finish(runId, '{"ok":true}');
    expect(run.status).toBe("failed");
    expect((await synthesizeStep(runId)).error).toContain("conditions");
  });

  test("a validation retry dispatches a fresh task and validates its output", async () => {
    const runId = await startRun({ checks: { validation: { ...validation, retry: RETRY_ONCE } } });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;
    await completeTask(first.id, '{"ok":false}');
    await waitFor(async () => (await synthesizeStep(runId)).nextRetryAt, "validation retry");
    startRetryPoller(registry, 10);
    await waitForRedrive(step.id, first);
    await waitFor(async () => (await synthesizeStep(runId)).status === "waiting", "new attempt");
    const run = await finish(runId, '{"ok":true}');
    expect(run.status).toBe("completed");
    expect((await synthesizeStep(runId)).retryCount).toBe(1);
    expect(run.context).toMatchObject({ synthesize: { taskOutput: { ok: true } } });
  });

  test("an advisory validator selects only its fail port", async () => {
    const workflow = await createWorkflow({
      name: `advisory-task-${crypto.randomUUID()}`,
      definition: {
        nodes: [
          {
            id: "synthesize",
            type: "agent-task",
            config: { template: "Synthesize" },
            validation: { ...validation, mustPass: false },
            next: { pass: "publish", fail: "revise" },
          },
          { id: "publish", type: "notify", config: { channel: "swarm", template: "publish" } },
          { id: "revise", type: "notify", config: { channel: "swarm", template: "revise" } },
        ],
      },
    });
    const runId = await startWorkflowExecution(workflow, {}, registry);
    expect((await finish(runId, '{"ok":false}')).status).toBe("completed");
    expect((await synthesizeStep(runId)).nextPort).toBe("fail");
    expect((await getWorkflowRunStepsByRunId(runId)).map((s) => s.nodeId)).toEqual([
      "synthesize",
      "revise",
    ]);
  });

  test("overlapping sweeps validate once and cancellation wins before settlement", async () => {
    const runId = await startRun({ checks: { validation } });
    const step = await synthesizeStep(runId);
    const task = (await getTaskByWorkflowRunStepId(step.id))!;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const validator = registry.get("property-match");
    const original = validator.run.bind(validator);
    const check = spyOn(validator, "run").mockImplementation(async (input) => {
      entered.resolve();
      await release.promise;
      return original(input);
    });
    teardownResumeListener?.();
    let sweep: Promise<number> | undefined;
    try {
      await completeTask(task.id, '{"ok":true}');
      sweep = recoverIncompleteRuns(registry);
      await entered.promise;
      await recoverIncompleteRuns(registry);
      expect(check).toHaveBeenCalledTimes(1);
      await cancelWorkflowRun(runId);
    } finally {
      release.resolve();
      check.mockRestore();
      teardownResumeListener = setupWorkflowResumeListener(workflowEventBus, registry);
      await sweep;
    }
    expect((await getWorkflowRun(runId))?.status).toBe("cancelled");
    expect((await getWorkflowRunStepsByRunId(runId)).map((s) => s.status)).toEqual(["cancelled"]);
  });

  test("a valid parsed object reaches the successor once", async () => {
    const runId = await startRun({ checks: { outputSchema, validation } });
    const run = await finish(runId, '{"ok":true}');
    expect(run.status).toBe("completed");
    expect(run.context).toMatchObject({ synthesize: { taskOutput: { ok: true } } });
    expect((await getWorkflowRunStepsByRunId(runId)).map((s) => s.nodeId)).toEqual([
      "synthesize",
      "done",
    ]);
  });
});

describe("agent-task node.retry on task failure", () => {
  test("a superseded task with retry {maxRetries:1} is redriven once and the run continues", async () => {
    const runId = await startRun({ retry: RETRY_ONCE });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    await failTask(first.id, "superseded_workflow_task");

    // Queued for the poller: step failed with nextRetryAt, run not failed,
    // failed task detached so the executor creates a fresh one.
    const queued = await waitFor(async () => {
      const s = await synthesizeStep(runId);
      return s.status === "failed" && s.nextRetryAt != null ? s : null;
    }, "step queued for retry");
    expect(queued.retryCount).toBe(1);
    expect(queued.error).toBe("superseded_workflow_task");
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
    expect((await getTaskById(first.id))!.workflowRunStepId).toBeFalsy();
    expect((await getTaskById(first.id))!.status).toBe("superseded");

    startRetryPoller(registry, 10);
    const second = await waitForRedrive(step.id, first);
    expect(second.status).not.toBe("failed");
    const waiting = await waitFor(async () => {
      const s = await synthesizeStep(runId);
      return s.status === "waiting" ? s : null;
    }, "step waiting on redriven task");
    expect(waiting.id).toBe(step.id);
    stopRetryPoller();

    await completeTask(second.id, "synthesis done");
    const run = await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "completed" ? r : null;
    }, "run completed");
    expect(run.status).toBe("completed");
    const steps = await getWorkflowRunStepsByRunId(runId);
    expect(steps.filter((s) => s.nodeId === "synthesize")).toHaveLength(1);
    expect(steps.find((s) => s.nodeId === "done")?.status).toBe("completed");
  });

  test("a real failure with a queued retry keeps its task failed", async () => {
    const runId = await startRun({ retry: RETRY_ONCE });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    await failTask(first.id, "boom");
    await waitFor(async () => {
      const s = await synthesizeStep(runId);
      return s.status === "failed" && s.nextRetryAt != null ? s : null;
    }, "step queued for retry");
    const failed = (await getTaskById(first.id))!;
    expect(failed.workflowRunStepId).toBeFalsy();
    expect(failed.status).toBe("failed");
  });

  test("a second failure exhausts retries and falls through to onNodeFailure", async () => {
    const runId = await startRun({ retry: RETRY_ONCE, onNodeFailure: "continue" });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    await failTask(first.id, "superseded_workflow_task");
    startRetryPoller(registry, 10);
    const second = await waitForRedrive(step.id, first);
    await waitFor(async () => {
      const s = await synthesizeStep(runId);
      return s.status === "waiting" ? s : null;
    }, "step waiting on redriven task");
    stopRetryPoller();

    // A late duplicate event for the FIRST task must not consume the retry
    // budget or touch the step now bound to the second task.
    workflowEventBus.emit("task.failed", {
      taskId: first.id,
      failureReason: "duplicate",
      workflowRunId: runId,
      workflowRunStepId: step.id,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((await synthesizeStep(runId)).status).toBe("waiting");

    await failTask(second.id, "superseded_workflow_task");
    const run = await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "completed" ? r : null;
    }, "run completed via onNodeFailure:continue");
    expect(run.status).toBe("completed");
    const finalStep = await synthesizeStep(runId);
    expect(finalStep.status).toBe("completed");
    expect(finalStep.retryCount).toBe(1);
    expect(finalStep.nextRetryAt).toBeFalsy();
    expect(JSON.stringify(finalStep.output)).toContain("[FAILED:");
    // No third task was ever created.
    expect((await getTaskByWorkflowRunStepId(step.id))!.id).toBe(second.id);
    // The run went on without the step: the last cut is not a real failure.
    const lastCut = (await getTaskById(second.id))!;
    expect(lastCut.status).toBe("superseded");
    expect(lastCut.failureReason).toBe("superseded_workflow_task");
  });

  test("a node without retry fails the run exactly as before on a non-supersede failure", async () => {
    const runId = await startRun({});
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    await failTask(first.id, "agent crashed");

    const run = await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "failed" ? r : null;
    }, "run failed");
    expect(run.error).toContain("agent crashed");
    const failedStep = await synthesizeStep(runId);
    expect(failedStep.status).toBe("failed");
    expect(failedStep.retryCount).toBe(0);
    expect(failedStep.nextRetryAt).toBeFalsy();
    expect((await getTaskByWorkflowRunStepId(step.id))!.id).toBe(first.id);
    expect((await getTaskById(first.id))!.status).toBe("failed");
  });

  test("a cancelled task never retries, even with retry set", async () => {
    const runId = await startRun({ retry: RETRY_ONCE });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    await cancelTask(first.id, "operator cancel");

    const run = await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "failed" ? r : null;
    }, "run failed");
    expect(run.error).toContain("cancelled");
    const failedStep = await synthesizeStep(runId);
    expect(failedStep.retryCount).toBe(0);
    expect(failedStep.nextRetryAt).toBeFalsy();
    expect((await getTaskByWorkflowRunStepId(step.id))!.id).toBe(first.id);
  });

  test("the recovery sweep applies the same retry when it sees the failed task first", async () => {
    const runId = await startRun({ retry: RETRY_ONCE });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    // Detach the live listener so only the heartbeat sweep sees the failure.
    teardownResumeListener?.();
    try {
      await failTask(first.id, "superseded_workflow_task");
      await recoverIncompleteRuns(registry);
    } finally {
      teardownResumeListener = setupWorkflowResumeListener(workflowEventBus, registry);
    }

    const queued = await synthesizeStep(runId);
    expect(queued.status).toBe("failed");
    expect(queued.nextRetryAt).toBeTruthy();
    expect(queued.retryCount).toBe(1);
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");

    startRetryPoller(registry, 10);
    const second = await waitForRedrive(step.id, first);
    expect(second.id).not.toBe(first.id);
  });
});

/** Wait for the step to be queued for the poller, then make it due now. */
async function waitForQueuedRetry(runId: string): Promise<WorkflowRunStep> {
  const queued = await waitFor(async () => {
    const s = await synthesizeStep(runId);
    return s.status === "failed" && s.nextRetryAt != null ? s : null;
  }, "step queued for retry");
  await updateWorkflowRunStep(queued.id, { nextRetryAt: new Date(Date.now() - 1).toISOString() });
  return queued;
}

describe("a queued agent-task retry when a sibling fails the run", () => {
  async function failParallelRun(cause: "review" | "step cap" = "review") {
    const workflow = await createWorkflow({
      name: `parallel-retry-${crypto.randomUUID()}`,
      definition: {
        onNodeFailure: "fail",
        nodes: [
          {
            id: "start",
            type: "notify",
            config: { channel: "swarm", template: "start" },
            next: ["review", "synthesize", "quick"],
          },
          { id: "review", type: "agent-task", config: { template: "Review" }, next: "after" },
          {
            id: "synthesize",
            type: "agent-task",
            config: { template: "Synthesize" },
            retry: { ...RETRY_ONCE, baseDelayMs: 60_000, maxDelayMs: 60_000 },
            next: "after",
          },
          {
            id: "quick",
            type: "notify",
            config: { channel: "swarm", template: "quick" },
            next: "after",
          },
          { id: "after", type: "notify", config: { channel: "swarm", template: "after" } },
        ],
      },
    });
    const runId = await startWorkflowExecution(workflow, {}, registry);
    const steps = await getWorkflowRunStepsByRunId(runId);
    const review = steps.find((s) => s.nodeId === "review")!;
    const synthesize = steps.find((s) => s.nodeId === "synthesize")!;

    await failTask((await getTaskByWorkflowRunStepId(synthesize.id))!.id, "transient failure");
    await waitFor(async () => (await synthesizeStep(runId)).nextRetryAt, "synthesis retry queued");
    expect((await getWorkflowRun(runId))?.status).toBe("waiting");
    const reviewTask = (await getTaskByWorkflowRunStepId(review.id))!;
    const previous = process.env.WORKFLOW_MAX_STEPS_PER_RUN;
    try {
      if (cause === "step cap") {
        process.env.WORKFLOW_MAX_STEPS_PER_RUN = String(steps.length);
        await completeTask(reviewTask.id, "reviewed");
      } else {
        await failTask(reviewTask.id, "review failed");
      }
      const failed = await waitFor(async () => {
        const run = await getWorkflowRun(runId);
        return run?.status === "failed" ? run : null;
      }, "run failed");
      expect(failed.error).toContain(cause === "step cap" ? "Circuit breaker" : "review failed");
      return { runId, synthesize, error: failed.error };
    } finally {
      if (previous === undefined) delete process.env.WORKFLOW_MAX_STEPS_PER_RUN;
      else process.env.WORKFLOW_MAX_STEPS_PER_RUN = previous;
    }
  }

  test.each(["review", "step cap"] as const)("the poller preserves a %s failure", async (cause) => {
    const { runId, synthesize, error } = await failParallelRun(cause);
    await updateWorkflowRunStep(synthesize.id, { nextRetryAt: new Date(0).toISOString() });
    startRetryPoller(registry, 10);
    await waitFor(async () => !(await synthesizeStep(runId)).nextRetryAt, "queued retry retired");
    stopRetryPoller();

    expect(await getWorkflowRun(runId)).toMatchObject({ status: "failed", error });
    expect(await synthesizeStep(runId)).toMatchObject({
      status: "failed",
      error: "transient failure",
    });
    expect(await getTaskByWorkflowRunStepId(synthesize.id)).toBeNull();
  });

  test("an explicit run retry supersedes the queued attempt before the poller ticks", async () => {
    const { runId, synthesize } = await failParallelRun();
    await retryFailedRun(runId, registry);

    expect((await db.getWorkflowRunStep(synthesize.id))!.nextRetryAt).toBeFalsy();
    expect(await getTaskByWorkflowRunStepId(synthesize.id)).toBeNull();
    const started = await getWorkflowRunStepsByRunId(runId);
    const waiting = started.filter((s) => s.status === "waiting");
    expect(waiting.map((s) => s.nodeId).sort()).toEqual(["review", "synthesize"]);
    for (const step of waiting) {
      expect((await getWorkflowRunStepsByRunId(runId)).some((s) => s.nodeId === "after")).toBe(
        false,
      );
      await completeTask((await getTaskByWorkflowRunStepId(step.id))!.id, "done");
      await waitFor(
        async () => (await db.getWorkflowRunStep(step.id))?.status === "completed",
        "retried step completed",
      );
    }
    await waitFor(
      async () => (await getWorkflowRun(runId))?.status === "completed",
      "run completed",
    );
    const final = await getWorkflowRunStepsByRunId(runId);
    expect(final.filter((s) => s.nodeId === "after").map((s) => s.status)).toEqual(["completed"]);
    expect((await getWorkflowRun(runId))?.error).toBeUndefined();
  });
});

test("a self-loop does not wait on its own unstarted step or pending manual retry", async () => {
  const workflow = await createWorkflow({
    name: `retry-loop-${crypto.randomUUID()}`,
    definition: {
      nodes: [
        {
          id: "start",
          type: "notify",
          config: { channel: "swarm", template: "start" },
          next: "check",
        },
        {
          id: "check",
          type: "agent-task",
          config: { template: "Check" },
          next: { pass: "done", fail: "check" },
        },
        { id: "done", type: "notify", config: { channel: "swarm", template: "done" } },
      ],
    },
  });
  const runId = await startWorkflowExecution(workflow, {}, registry);
  const waitingCheck = async () =>
    (await getWorkflowRunStepsByRunId(runId)).find(
      (step) => step.nodeId === "check" && step.status === "waiting",
    );
  const first = await waitingCheck();
  expect(first).toBeDefined();
  const firstTask = (await getTaskByWorkflowRunStepId(first!.id))!;
  await failTask(firstTask.id, "check failed");
  await waitFor(async () => (await getWorkflowRun(runId))?.status === "failed", "run failed");
  await retryFailedRun(runId, registry);
  const retried = await waitingCheck();
  expect(retried).toBeDefined();
  expect((await getTaskByWorkflowRunStepId(retried!.id))!.id).not.toBe(firstTask.id);
  expect((await getWorkflowRun(runId))?.status).toBe("waiting");
});

describe("implicit retry for a superseded task on a node without retry", () => {
  test("a cut is redriven once after the static delay; a second cut follows onNodeFailure", async () => {
    const runId = await startRun({});
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    const cutAt = Date.now();
    await failTask(first.id, SUPERSEDED_WORKFLOW_TASK_REASON);

    const queued = await waitFor(async () => {
      const s = await synthesizeStep(runId);
      return s.status === "failed" && s.nextRetryAt != null ? s : null;
    }, "step queued for retry");
    expect(queued.retryCount).toBe(1);
    expect(queued.maxRetries).toBe(1);
    expect(queued.error).toBe(SUPERSEDED_WORKFLOW_TASK_REASON);
    const delayMs = new Date(queued.nextRetryAt!).getTime() - cutAt;
    expect(delayMs).toBeGreaterThanOrEqual(SUPERSEDE_RETRY_POLICY.baseDelayMs - 1000);
    expect(delayMs).toBeLessThanOrEqual(SUPERSEDE_RETRY_POLICY.baseDelayMs + 5000);
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
    const cut = (await getTaskById(first.id))!;
    expect(cut.workflowRunStepId).toBeFalsy();
    // A cut with a queued retry is not a real failure.
    expect(cut.status).toBe("superseded");
    expect(cut.statusKind).toBe("workflow_retry");
    expect(cut.failureReason).toBe(SUPERSEDED_WORKFLOW_TASK_REASON);
    // It never gets a resume: the heartbeat orphan repair must not see it.
    const orphans = await getSupersededTasksWithoutResume(
      new Date(Date.now() + 60_000).toISOString(),
      new Date(0).toISOString(),
    );
    expect(orphans.map((t) => t.id)).not.toContain(first.id);

    await waitForQueuedRetry(runId);
    startRetryPoller(registry, 10);
    const second = await waitForRedrive(step.id, first);
    await waitFor(async () => {
      const s = await synthesizeStep(runId);
      return s.status === "waiting" ? s : null;
    }, "step waiting on redriven task");
    stopRetryPoller();

    await failTask(second.id, SUPERSEDED_WORKFLOW_TASK_REASON);
    const run = await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "failed" ? r : null;
    }, "run failed via onNodeFailure:fail");
    expect(run.error).toContain(SUPERSEDED_WORKFLOW_TASK_REASON);
    const finalStep = await synthesizeStep(runId);
    expect(finalStep.status).toBe("failed");
    expect(finalStep.retryCount).toBe(1);
    expect(finalStep.nextRetryAt).toBeFalsy();
    expect((await getTaskByWorkflowRunStepId(step.id))!.id).toBe(second.id);
    // Retries exhausted: the step really failed, so its task stays failed.
    expect((await getTaskById(second.id))!.status).toBe("failed");
  });

  test("explicit retry {maxRetries:0} opts out: the cut fails the run", async () => {
    const runId = await startRun({ retry: { ...RETRY_ONCE, maxRetries: 0 } });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    await failTask(first.id, SUPERSEDED_WORKFLOW_TASK_REASON);

    const run = await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "failed" ? r : null;
    }, "run failed");
    expect(run.error).toContain(SUPERSEDED_WORKFLOW_TASK_REASON);
    const failedStep = await synthesizeStep(runId);
    expect(failedStep.retryCount).toBe(0);
    expect(failedStep.nextRetryAt).toBeFalsy();
    expect((await getTaskByWorkflowRunStepId(step.id))!.id).toBe(first.id);
    // No retry: the step really failed, so the cut stays failed.
    expect((await getTaskById(first.id))!.status).toBe("failed");
  });

  test("the recovery sweep reads the cut from the task row", async () => {
    const runId = await startRun({});
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    teardownResumeListener?.();
    try {
      await failTask(first.id, SUPERSEDED_WORKFLOW_TASK_REASON);
      await recoverIncompleteRuns(registry);
    } finally {
      teardownResumeListener = setupWorkflowResumeListener(workflowEventBus, registry);
    }

    const queued = await synthesizeStep(runId);
    expect(queued.status).toBe("failed");
    expect(queued.nextRetryAt).toBeTruthy();
    expect(queued.retryCount).toBe(1);
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
    expect((await getTaskById(first.id))!.status).toBe("superseded");
  });
});

describe("a cut the workflow carries on without", () => {
  const NO_RETRY = { ...RETRY_ONCE, maxRetries: 0 };

  test("onNodeFailure:continue moves the cut to superseded and keeps it bound", async () => {
    const runId = await startRun({ retry: NO_RETRY, onNodeFailure: "continue" });
    const step = await synthesizeStep(runId);
    const cut = (await getTaskByWorkflowRunStepId(step.id))!;

    await failTask(cut.id, SUPERSEDED_WORKFLOW_TASK_REASON);
    await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "completed" ? r : null;
    }, "run completed via onNodeFailure:continue");
    expect((await synthesizeStep(runId)).status).toBe("completed");
    const task = (await getTaskById(cut.id))!;
    expect(task.status).toBe("superseded");
    expect(task.failureReason).toBe(SUPERSEDED_WORKFLOW_TASK_REASON);
    expect(task.workflowRunStepId).toBe(step.id);
    // A bound cut gets no resume either.
    const orphans = await getSupersededTasksWithoutResume(
      new Date(Date.now() + 60_000).toISOString(),
      new Date(0).toISOString(),
    );
    expect(orphans.map((t) => t.id)).not.toContain(cut.id);
  });

  test("the recovery sweep applies the same rule", async () => {
    const runId = await startRun({ retry: NO_RETRY, onNodeFailure: "continue" });
    const step = await synthesizeStep(runId);
    const cut = (await getTaskByWorkflowRunStepId(step.id))!;

    teardownResumeListener?.();
    try {
      await failTask(cut.id, SUPERSEDED_WORKFLOW_TASK_REASON);
      await recoverIncompleteRuns(registry);
    } finally {
      teardownResumeListener = setupWorkflowResumeListener(workflowEventBus, registry);
    }

    expect((await synthesizeStep(runId)).status).toBe("completed");
    expect((await getTaskById(cut.id))!.status).toBe("superseded");
  });

  test("a real failure the workflow carries on without stays failed", async () => {
    const runId = await startRun({ onNodeFailure: "continue" });
    const step = await synthesizeStep(runId);
    const task = (await getTaskByWorkflowRunStepId(step.id))!;

    await failTask(task.id, "agent crashed");
    await waitFor(async () => {
      const r = await getWorkflowRun(runId);
      return r?.status === "completed" ? r : null;
    }, "run completed via onNodeFailure:continue");
    expect((await getTaskById(task.id))!.status).toBe("failed");
  });
});

describe("recovery sweep holding a stale failed-task snapshot", () => {
  /**
   * Recovery snapshots task A as failed, then pauses. Meanwhile the live
   * task.failed handler queues A's retry and the poller binds task B to the
   * same step, back in `waiting`. When recovery resumes on its stale A row it
   * must leave the step bound to B alone.
   */
  async function raceStaleRecovery(maxRetries: number) {
    const runId = await startRun({ retry: { ...RETRY_ONCE, maxRetries } });
    const step = await synthesizeStep(runId);
    const first = (await getTaskByWorkflowRunStepId(step.id))!;

    let releaseSnapshot!: () => void;
    const snapshotHeld = new Promise<void>((r) => {
      releaseSnapshot = r;
    });
    let snapshotTaken!: () => void;
    const snapshotReady = new Promise<void>((r) => {
      snapshotTaken = r;
    });
    const realGetStuck = db.getStuckWorkflowRuns;
    const spy = spyOn(db, "getStuckWorkflowRuns").mockImplementation(async () => {
      const rows = await realGetStuck();
      snapshotTaken();
      await snapshotHeld;
      return rows;
    });

    let recovery: Promise<unknown> | undefined;
    try {
      // Fail A with the listener detached so the sweep's snapshot sees it.
      teardownResumeListener?.();
      try {
        await failTask(first.id, "superseded_workflow_task");
        recovery = recoverIncompleteRuns(registry);
        await snapshotReady;
      } finally {
        teardownResumeListener = setupWorkflowResumeListener(workflowEventBus, registry);
      }

      // The live event for A arrives late: retry queued, B dispatched.
      workflowEventBus.emit("task.failed", {
        taskId: first.id,
        failureReason: "superseded_workflow_task",
        workflowRunId: runId,
        workflowRunStepId: step.id,
      });
      startRetryPoller(registry, 10);
      const second = await waitForRedrive(step.id, first);
      await waitFor(async () => {
        const s = await synthesizeStep(runId);
        return s.status === "waiting" ? s : null;
      }, "step waiting on redriven task");
      stopRetryPoller();

      releaseSnapshot();
      await recovery;
      recovery = undefined;

      const after = await synthesizeStep(runId);
      expect(after.status).toBe("waiting");
      expect(after.retryCount).toBe(1);
      expect(after.nextRetryAt).toBeFalsy();
      expect((await getWorkflowRun(runId))!.status).toBe("waiting");
      expect((await getTaskByWorkflowRunStepId(step.id))!.id).toBe(second.id);
    } finally {
      releaseSnapshot();
      await recovery;
      spy.mockRestore();
    }
  }

  test("with retries left, the stale snapshot does not consume another retry", async () => {
    await raceStaleRecovery(3);
  });

  test("with retries exhausted, the stale snapshot does not route onNodeFailure", async () => {
    await raceStaleRecovery(1);
  });
});

// The retry poller is serial: a script node of an extension that it runs must never wait for a
// run slot of the extension (`ExecutorMeta.noRunSlotWait`), or every other retry waits behind it.
test("the retry poller runs a step with noRunSlotWait, and the first walk without it", async () => {
  const workflow = await createWorkflow({
    name: `slot-probe-${Date.now()}`,
    definition: { nodes: [{ id: "probe", type: "slot-probe", config: {}, retry: RETRY_ONCE }] },
  });
  const runId = await startWorkflowExecution(workflow, {}, registry);
  await waitFor(async () => {
    const step = (await getWorkflowRunStepsByRunId(runId)).find((s) => s.nodeId === "probe");
    return step?.status === "failed" && step.nextRetryAt != null;
  }, "probe step queued for retry");
  startRetryPoller(registry, 10);
  await waitFor(
    async () => (await getWorkflowRun(runId))?.status === "completed",
    "run completed after the retry",
  );
  expect(slotProbe.attempts).toEqual([undefined, true]);
});
