import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import * as db from "../be/db";
import {
  closeDb,
  completeTask,
  createWorkflow,
  failTask,
  getTaskByWorkflowRunStepId,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
} from "../be/db";
import type { WorkflowDefinition } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { InProcessEventBus } from "../workflows/event-bus";
import { AgentTaskExecutor } from "../workflows/executors/agent-task";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorResult,
} from "../workflows/executors/base";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { setupWorkflowResumeListener } from "../workflows/resume";
import { interpolate } from "../workflows/template";
import { waitForRunStatus } from "./workflow-wait";

// A task.* lifecycle event only moves a workflow step when the step's bound
// task row agrees with it: the event names that task, and the task is already
// in the matching terminal status.

const TEST_DB_PATH = "./test-workflow-resume-task-row.sqlite";

class EchoExecutor extends BaseExecutor<typeof EchoExecutor.schema, typeof EchoExecutor.outSchema> {
  static readonly schema = z.object({ message: z.string() });
  static readonly outSchema = z.object({ echo: z.string() });
  readonly type = "echo";
  readonly mode = "instant" as const;
  readonly configSchema = EchoExecutor.schema;
  readonly outputSchema = EchoExecutor.outSchema;
  protected async execute(
    config: z.infer<typeof EchoExecutor.schema>,
  ): Promise<ExecutorResult<z.infer<typeof EchoExecutor.outSchema>>> {
    return { status: "success", output: { echo: config.message } };
  }
}

// Isolated bus: the db mutators' own after-commit emits go to the singleton
// bus, so only the events this file emits reach the listener under test.
const bus = new InProcessEventBus();
const deps: ExecutorDependencies = {
  db: db as typeof import("../be/db"),
  eventBus: bus,
  interpolate: (template, ctx) => interpolate(template, ctx).result,
};
const registry = new ExecutorRegistry();
let teardown: (() => void) | undefined;

beforeAll(() => {
  initDb(TEST_DB_PATH);
  registry.register(new EchoExecutor(deps));
  registry.register(new AgentTaskExecutor(deps));
  teardown = setupWorkflowResumeListener(bus, registry);
});

afterAll(async () => {
  teardown?.();
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(`${TEST_DB_PATH}${suffix}`).catch(() => {});
  }
});

const definition: WorkflowDefinition = {
  nodes: [
    { id: "task1", type: "agent-task", config: { template: "Do the work" }, next: "done" },
    { id: "done", type: "echo", config: { message: "after" } },
  ],
};

async function waitingRun() {
  const workflow = await createWorkflow({
    name: `resume-task-row-${crypto.randomUUID()}`,
    definition,
  });
  const runId = await startWorkflowExecution(workflow, {}, registry);
  expect((await getWorkflowRun(runId))!.status).toBe("waiting");
  const step = (await getWorkflowRunStepsByRunId(runId)).find((s) => s.nodeId === "task1")!;
  expect(step.status).toBe("waiting");
  const task = (await getTaskByWorkflowRunStepId(step.id))!;
  expect(task.status).not.toBe("completed");
  return { runId, stepId: step.id, taskId: task.id };
}

async function stepStatus(runId: string, stepId: string) {
  return (await getWorkflowRunStepsByRunId(runId)).find((s) => s.id === stepId)?.status;
}

// Lets the fire-and-forget listener finish before asserting nothing moved.
const settle = () => Bun.sleep(300);

describe("task lifecycle events and the bound task row", () => {
  test("control: a completed bound task resumes the run with its output", async () => {
    const { runId, stepId, taskId } = await waitingRun();
    await completeTask(taskId, "real output");
    bus.emit("task.completed", {
      taskId,
      output: "real output",
      workflowRunId: runId,
      workflowRunStepId: stepId,
    });
    await waitForRunStatus(runId, "completed");
    const step = (await getWorkflowRunStepsByRunId(runId)).find((s) => s.id === stepId)!;
    expect(step.status).toBe("completed");
    expect((step.output as { taskOutput?: unknown }).taskOutput).toBe("real output");
  });

  test("control: a failed bound task fails the run", async () => {
    const { runId, stepId, taskId } = await waitingRun();
    await failTask(taskId, "agent gave up");
    bus.emit("task.failed", {
      taskId,
      failureReason: "agent gave up",
      workflowRunId: runId,
      workflowRunStepId: stepId,
    });
    await waitForRunStatus(runId, "failed");
    expect(await stepStatus(runId, stepId)).toBe("failed");
  });

  test("task.completed for a bound task that is still open leaves the step waiting", async () => {
    const { runId, stepId, taskId } = await waitingRun();
    bus.emit("task.completed", {
      taskId,
      output: "not from the task",
      workflowRunId: runId,
      workflowRunStepId: stepId,
    });
    await settle();
    expect(await stepStatus(runId, stepId)).toBe("waiting");
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
  });

  test("task.completed without a taskId leaves the step waiting", async () => {
    const { runId, stepId } = await waitingRun();
    bus.emit("task.completed", {
      output: "not from the task",
      workflowRunId: runId,
      workflowRunStepId: stepId,
    });
    await settle();
    expect(await stepStatus(runId, stepId)).toBe("waiting");
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
  });

  test("task.failed for a bound task that is still open leaves the run waiting", async () => {
    const { runId, stepId, taskId } = await waitingRun();
    bus.emit("task.failed", {
      taskId,
      failureReason: "not from the task",
      workflowRunId: runId,
      workflowRunStepId: stepId,
    });
    await settle();
    expect(await stepStatus(runId, stepId)).toBe("waiting");
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
  });

  test("task.skipped for a bound task that is still open leaves the run waiting", async () => {
    const { runId, stepId, taskId } = await waitingRun();
    bus.emit("task.skipped", { taskId, workflowRunId: runId, workflowRunStepId: stepId });
    await settle();
    expect(await stepStatus(runId, stepId)).toBe("waiting");
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
  });

  test("task.completed naming another run leaves both runs waiting", async () => {
    const a = await waitingRun();
    const b = await waitingRun();
    await completeTask(a.taskId, "real output");
    bus.emit("task.completed", {
      taskId: a.taskId,
      output: "real output",
      workflowRunId: b.runId,
      workflowRunStepId: a.stepId,
    });
    await settle();
    expect(await stepStatus(a.runId, a.stepId)).toBe("waiting");
    expect((await getWorkflowRun(a.runId))!.status).toBe("waiting");
    expect((await getWorkflowRun(b.runId))!.status).toBe("waiting");
  });

  test("task.cancelled without a taskId leaves the run waiting", async () => {
    const { runId, stepId } = await waitingRun();
    bus.emit("task.cancelled", { workflowRunId: runId, workflowRunStepId: stepId });
    await settle();
    expect(await stepStatus(runId, stepId)).toBe("waiting");
    expect((await getWorkflowRun(runId))!.status).toBe("waiting");
  });
});
