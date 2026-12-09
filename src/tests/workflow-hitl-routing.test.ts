import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import {
  closeDb,
  completeTask,
  createTaskExtended,
  createWorkflow,
  deleteWorkflow,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
} from "../be/db";
import type { Workflow, WorkflowDefinition } from "../types";
import { isWorkflowRunActive, startWorkflowExecution } from "../workflows/engine";
import { InProcessEventBus } from "../workflows/event-bus";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorResult,
} from "../workflows/executors/base";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { setupWorkflowResumeListener } from "../workflows/resume";
import { waitForRunStatus } from "./workflow-wait";

const TEST_DB_PATH = "./test-workflow-hitl-routing.sqlite";

// ─── Test Executors ──────────────────────────────────────────

/** A mock async executor that simulates HITL behavior — returns async result to pause the workflow */
class MockHITLExecutor extends BaseExecutor<
  typeof MockHITLExecutor.schema,
  typeof MockHITLExecutor.outSchema
> {
  static readonly schema = z.object({ title: z.string() });
  static readonly outSchema = z.object({
    requestId: z.string(),
    status: z.string(),
    responses: z.record(z.string(), z.unknown()).nullable(),
  });

  readonly type = "mock-hitl";
  readonly mode = "async" as const;
  readonly configSchema = MockHITLExecutor.schema;
  readonly outputSchema = MockHITLExecutor.outSchema;

  /** Store the generated requestId so the test can use it */
  lastRequestId: string | null = null;

  protected async execute(
    config: z.infer<typeof MockHITLExecutor.schema>,
    _context: Readonly<Record<string, unknown>>,
    meta: import("../types").ExecutorMeta,
  ): Promise<ExecutorResult<z.infer<typeof MockHITLExecutor.outSchema>>> {
    // Create a real approval request in the DB so resumeFromApprovalResolution can find it
    const requestId = crypto.randomUUID();
    this.lastRequestId = requestId;

    await this.deps.db.createApprovalRequest({
      id: requestId,
      title: config.title,
      questions: [{ id: "q1", type: "approval", label: "Approve?", required: true }],
      approvers: { policy: "any" as const },
      workflowRunId: meta.runId,
      workflowRunStepId: meta.stepId,
    });

    return {
      status: "success",
      async: true,
      waitFor: "approval.resolved",
      correlationId: requestId,
    } as unknown as ExecutorResult<z.infer<typeof MockHITLExecutor.outSchema>>;
  }
}

/** A mock async executor that simulates agent-task behavior — returns async, then completes via event */
class MockAsyncTaskExecutor extends BaseExecutor<
  typeof MockAsyncTaskExecutor.schema,
  typeof MockAsyncTaskExecutor.outSchema
> {
  static readonly schema = z.object({ template: z.string() });
  static readonly outSchema = z.object({ taskId: z.string(), taskOutput: z.unknown() });

  readonly type = "mock-async-task";
  readonly mode = "async" as const;
  readonly configSchema = MockAsyncTaskExecutor.schema;
  readonly outputSchema = MockAsyncTaskExecutor.outSchema;

  /** Store run/step/task info so the test can complete the bound task */
  lastMeta: { runId: string; stepId: string; nodeId: string; taskId: string } | null = null;

  protected async execute(
    _config: z.infer<typeof MockAsyncTaskExecutor.schema>,
    _context: Readonly<Record<string, unknown>>,
    meta: import("../types").ExecutorMeta,
  ): Promise<ExecutorResult<z.infer<typeof MockAsyncTaskExecutor.outSchema>>> {
    // The resume listener only acts on a task row bound to the step.
    const task = await createTaskExtended("Generate a question", {
      workflowRunId: meta.runId,
      workflowRunStepId: meta.stepId,
    });
    this.lastMeta = {
      runId: meta.runId,
      stepId: meta.stepId,
      nodeId: meta.nodeId,
      taskId: task.id,
    };
    return {
      status: "success",
      async: true,
      waitFor: "task.completed",
      correlationId: meta.stepId,
    } as unknown as ExecutorResult<z.infer<typeof MockAsyncTaskExecutor.outSchema>>;
  }
}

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

// ─── Helpers ──────────────────────────────────────────────────

import * as db from "../be/db";

const mockDeps: ExecutorDependencies = {
  db: db as typeof import("../be/db"),
  eventBus: { emit: () => {}, on: () => {}, off: () => {} },
  interpolate: (t: string) => t,
};

/** Store the answer on the request row, as the respond route does before it emits. */
async function storeAnswer(
  requestId: string,
  status: "approved" | "rejected" | "timeout" | "cancelled",
  responses: Record<string, unknown> | null,
): Promise<void> {
  if (status === "cancelled") {
    await db.cancelApprovalRequestById(requestId, { reason: "test", resolvedBy: null });
  } else {
    await db.resolveApprovalRequest(requestId, { status, responses });
  }
}

let workflowCounter = 0;
const createdWorkflowIds: string[] = [];

async function makeWorkflow(def: WorkflowDefinition): Promise<Workflow> {
  workflowCounter++;
  const workflow = await createWorkflow({
    name: `test-hitl-routing-${workflowCounter}-${Date.now()}`,
    definition: def,
  });
  createdWorkflowIds.push(workflow.id);
  return workflow;
}

/** True once the walk has parked on a waiting `nodeId` step other than `notStepId`. */
async function stepIsWaiting(runId: string, nodeId: string, notStepId?: string): Promise<boolean> {
  if (isWorkflowRunActive(runId)) return false;
  return (await getWorkflowRunStepsByRunId(runId)).some(
    (s) => s.nodeId === nodeId && s.status === "waiting" && s.id !== notStepId,
  );
}

/**
 * Helper: creates a workflow with a HITL node that has port-based routing,
 * starts it, waits for it to go async, then emits an approval event.
 * Returns the run ID and step details for verification.
 *
 * `notify` sends a misleading approval.resolved for the step before the answer
 * is stored: one naming its still-pending request ("pending"), or one naming a
 * resolved request bound to another step ("foreign"), each carrying `status`.
 * `eventStatus` makes the real event's payload disagree with the stored answer.
 * The step must route only on the stored request bound to it.
 */
async function runHITLWorkflow(
  approvalStatus: "approved" | "rejected" | "timeout" | "cancelled",
  eventBus: InProcessEventBus,
  registry: ExecutorRegistry,
  opts: {
    notify?: { request: "pending" | "foreign"; status: "approved" | "rejected" | "timeout" };
    eventStatus?: "approved" | "rejected" | "timeout";
  } = {},
) {
  const def: WorkflowDefinition = {
    nodes: [
      { id: "start", type: "echo", config: { message: "begin" }, next: "review" },
      {
        id: "review",
        type: "mock-hitl",
        config: { title: "Review deployment" },
        next: {
          approved: "deploy",
          rejected: "generate-question",
          timeout: "notify-timeout",
        },
      },
      { id: "deploy", type: "echo", config: { message: "deploying" } },
      { id: "generate-question", type: "echo", config: { message: "generating question" } },
      { id: "notify-timeout", type: "echo", config: { message: "timed out" } },
    ],
  };

  const workflow = await makeWorkflow(def);
  const runId = await startWorkflowExecution(workflow, {}, registry);

  // At this point, "start" has completed and "review" is waiting
  const run = await getWorkflowRun(runId);
  expect(run!.status).toBe("waiting");

  const steps = await getWorkflowRunStepsByRunId(runId);
  const reviewStep = steps.find((s) => s.nodeId === "review");
  expect(reviewStep).toBeDefined();
  expect(reviewStep!.status).toBe("waiting");

  // Get the mock HITL executor's requestId
  const hitlExecutor = registry.get("mock-hitl") as MockHITLExecutor;
  const requestId = hitlExecutor.lastRequestId!;
  expect(requestId).toBeTruthy();

  if (opts.notify) {
    let notifiedId = requestId;
    if (opts.notify.request === "foreign") {
      notifiedId = crypto.randomUUID();
      await db.createApprovalRequest({
        id: notifiedId,
        title: "Another step's card",
        questions: [{ id: "q1", type: "approval", label: "Approve?", required: true }],
        approvers: { policy: "any" },
        workflowRunId: runId,
        workflowRunStepId: steps.find((s) => s.nodeId === "start")!.id,
      });
      await storeAnswer(notifiedId, opts.notify.status, { q1: true });
    }
    eventBus.emit("approval.resolved", {
      requestId: notifiedId,
      status: opts.notify.status,
      responses: { q1: true },
      workflowRunId: runId,
      workflowRunStepId: reviewStep!.id,
    });
  }

  // Emit approval.resolved event — this triggers resumeFromApprovalResolution
  await storeAnswer(requestId, approvalStatus, approvalStatus === "approved" ? { q1: true } : null);
  const eventStatus = opts.eventStatus ?? approvalStatus;
  eventBus.emit("approval.resolved", {
    requestId,
    status: eventStatus,
    responses: eventStatus === "approved" ? { q1: true } : null,
    workflowRunId: runId,
    workflowRunStepId: reviewStep!.id,
  });

  // The handler walks the graph fire-and-forget. A cancelled approval routes
  // nowhere, so there is no state to poll: give it a fixed window to (wrongly) act.
  if (approvalStatus === "cancelled") await Bun.sleep(10);
  else await waitForRunStatus(runId, "completed");

  return { runId, workflow };
}

// ─── Tests ────────────────────────────────────────────────────

describe("HITL port-based routing", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist
    }
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    for (const id of createdWorkflowIds) {
      try {
        await deleteWorkflow(id);
      } catch {
        // Already deleted
      }
    }
    closeDb();
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  test("approved → routes to 'approved' port successor (deploy)", async () => {
    const eventBus = new InProcessEventBus();
    const registry = new ExecutorRegistry();
    registry.register(new MockHITLExecutor({ ...mockDeps, eventBus }));
    registry.register(new EchoExecutor({ ...mockDeps, eventBus }));
    setupWorkflowResumeListener(eventBus, registry);

    // A notification for the still-pending card must not route the step.
    const { runId } = await runHITLWorkflow("approved", eventBus, registry, {
      notify: { request: "pending", status: "rejected" },
    });

    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");

    const steps = await getWorkflowRunStepsByRunId(runId);
    const stepNodeIds = steps.map((s) => s.nodeId);

    // Should have: start, review, deploy
    expect(stepNodeIds).toContain("start");
    expect(stepNodeIds).toContain("review");
    expect(stepNodeIds).toContain("deploy");

    // Should NOT have the rejected or timeout paths
    expect(stepNodeIds).not.toContain("generate-question");
    expect(stepNodeIds).not.toContain("notify-timeout");
  });

  test("rejected → routes to 'rejected' port successor (generate-question), NOT 'deploy'", async () => {
    const eventBus = new InProcessEventBus();
    const registry = new ExecutorRegistry();
    registry.register(new MockHITLExecutor({ ...mockDeps, eventBus }));
    registry.register(new EchoExecutor({ ...mockDeps, eventBus }));
    setupWorkflowResumeListener(eventBus, registry);

    // The stored answer wins over an event payload that disagrees with it.
    const { runId } = await runHITLWorkflow("rejected", eventBus, registry, {
      eventStatus: "approved",
    });

    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");

    const steps = await getWorkflowRunStepsByRunId(runId);
    const stepNodeIds = steps.map((s) => s.nodeId);

    // Should have: start, review, generate-question
    expect(stepNodeIds).toContain("start");
    expect(stepNodeIds).toContain("review");
    expect(stepNodeIds).toContain("generate-question");

    // Should NOT have the approved or timeout paths
    expect(stepNodeIds).not.toContain("deploy");
    expect(stepNodeIds).not.toContain("notify-timeout");
    expect(steps.find((s) => s.nodeId === "review")!.output).toMatchObject({ status: "rejected" });
  });

  test("cancelled → routes to no port; the step stays waiting", async () => {
    const eventBus = new InProcessEventBus();
    const registry = new ExecutorRegistry();
    registry.register(new MockHITLExecutor({ ...mockDeps, eventBus }));
    registry.register(new EchoExecutor({ ...mockDeps, eventBus }));
    setupWorkflowResumeListener(eventBus, registry);

    const { runId } = await runHITLWorkflow("cancelled", eventBus, registry);

    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("waiting");

    const steps = await getWorkflowRunStepsByRunId(runId);
    expect(steps.find((s) => s.nodeId === "review")!.status).toBe("waiting");
    expect(steps.map((s) => s.nodeId).sort()).toEqual(["review", "start"]);
    const tasks = await db
      .getDbClient()
      .query<{ id: string }>("SELECT id FROM agent_tasks WHERE workflowRunId = ?", [runId]);
    expect(tasks).toHaveLength(0);
  });

  test("timeout → routes to 'timeout' port successor (notify-timeout)", async () => {
    const eventBus = new InProcessEventBus();
    const registry = new ExecutorRegistry();
    registry.register(new MockHITLExecutor({ ...mockDeps, eventBus }));
    registry.register(new EchoExecutor({ ...mockDeps, eventBus }));
    setupWorkflowResumeListener(eventBus, registry);

    // A resolved card bound to another step must not route this one.
    const { runId } = await runHITLWorkflow("timeout", eventBus, registry, {
      notify: { request: "foreign", status: "approved" },
    });

    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");

    const steps = await getWorkflowRunStepsByRunId(runId);
    const stepNodeIds = steps.map((s) => s.nodeId);

    // Should have: start, review, notify-timeout
    expect(stepNodeIds).toContain("start");
    expect(stepNodeIds).toContain("review");
    expect(stepNodeIds).toContain("notify-timeout");

    // Should NOT have the approved or rejected paths
    expect(stepNodeIds).not.toContain("deploy");
    expect(stepNodeIds).not.toContain("generate-question");
  });

  test("loop: rejected → loops back to generate-question → review again → approved → deploy", async () => {
    const eventBus = new InProcessEventBus();
    const registry = new ExecutorRegistry();
    const hitlExecutor = new MockHITLExecutor({ ...mockDeps, eventBus });
    registry.register(hitlExecutor);
    registry.register(new EchoExecutor({ ...mockDeps, eventBus }));
    setupWorkflowResumeListener(eventBus, registry);

    // Workflow with a loop: start → generate → review → (rejected) → generate → review → (approved) → deploy
    // Note: generate-question needs a separate entry point (start) because it's
    // also a back-edge target from review-question, so findEntryNodes won't pick it up.
    const def: WorkflowDefinition = {
      nodes: [
        { id: "start", type: "echo", config: { message: "begin" }, next: "generate-question" },
        {
          id: "generate-question",
          type: "echo",
          config: { message: "generating" },
          next: "review-question",
        },
        {
          id: "review-question",
          type: "mock-hitl",
          config: { title: "Review the question" },
          next: {
            approved: "success",
            rejected: "generate-question",
          },
        },
        { id: "success", type: "echo", config: { message: "done" } },
      ],
    };

    const workflow = await makeWorkflow(def);
    const runId = await startWorkflowExecution(workflow, {}, registry);

    // After start: generate-question completed, review-question is waiting
    let run = await getWorkflowRun(runId);
    expect(run!.status).toBe("waiting");

    let steps = await getWorkflowRunStepsByRunId(runId);
    expect(steps).toHaveLength(3); // start + generate-question + review-question
    const reviewStep1 = steps.find((s) => s.nodeId === "review-question");
    expect(reviewStep1!.status).toBe("waiting");

    const requestId1 = hitlExecutor.lastRequestId!;

    // REJECT — should loop back to generate-question
    await storeAnswer(requestId1, "rejected", null);
    eventBus.emit("approval.resolved", {
      requestId: requestId1,
      status: "rejected",
      responses: null,
      workflowRunId: runId,
      workflowRunStepId: reviewStep1!.id,
    });
    await waitForRunStatus(runId, "waiting", () =>
      stepIsWaiting(runId, "review-question", reviewStep1!.id),
    );

    // After rejection: generate-question should have re-executed (2nd time),
    // and review-question should be waiting again (2nd time)
    run = await getWorkflowRun(runId);
    expect(run!.status).toBe("waiting");

    steps = await getWorkflowRunStepsByRunId(runId);
    // Should have: start, generate-question(1), review-question(1), generate-question(2), review-question(2)
    expect(steps).toHaveLength(5);

    const generateSteps = steps.filter((s) => s.nodeId === "generate-question");
    expect(generateSteps).toHaveLength(2); // Two iterations

    const reviewSteps = steps.filter((s) => s.nodeId === "review-question");
    expect(reviewSteps).toHaveLength(2); // Two iterations

    const reviewStep2 = reviewSteps.find((s) => s.status === "waiting");
    expect(reviewStep2).toBeDefined();

    const requestId2 = hitlExecutor.lastRequestId!;
    expect(requestId2).not.toBe(requestId1); // Different request

    // APPROVE — should go to success
    await storeAnswer(requestId2, "approved", { q1: true });
    eventBus.emit("approval.resolved", {
      requestId: requestId2,
      status: "approved",
      responses: { q1: true },
      workflowRunId: runId,
      workflowRunStepId: reviewStep2!.id,
    });
    await waitForRunStatus(runId, "completed");

    // Final state: completed with all steps
    run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");

    steps = await getWorkflowRunStepsByRunId(runId);
    // start + generate(1) + review(1) + generate(2) + review(2) + success = 6 steps
    expect(steps).toHaveLength(6);

    const successSteps = steps.filter((s) => s.nodeId === "success");
    expect(successSteps).toHaveLength(1);
    expect(successSteps[0]!.status).toBe("completed");
  });

  test("loop with async generate: rejected → async generate → HITL pauses again on 2nd iteration", async () => {
    const eventBus = new InProcessEventBus();
    const registry = new ExecutorRegistry();
    const hitlExecutor = new MockHITLExecutor({ ...mockDeps, eventBus });
    const asyncTaskExecutor = new MockAsyncTaskExecutor({ ...mockDeps, eventBus });
    registry.register(hitlExecutor);
    registry.register(asyncTaskExecutor);
    registry.register(new EchoExecutor({ ...mockDeps, eventBus }));
    setupWorkflowResumeListener(eventBus, registry);

    // Workflow: start → generate(async) → review(HITL) → success
    //                     ↑_______rejected_________|
    const def: WorkflowDefinition = {
      nodes: [
        { id: "start", type: "echo", config: { message: "begin" }, next: "generate-question" },
        {
          id: "generate-question",
          type: "mock-async-task",
          config: { template: "Generate a question" },
          next: "review-question",
        },
        {
          id: "review-question",
          type: "mock-hitl",
          config: { title: "Review the question" },
          next: {
            approved: "success",
            rejected: "generate-question",
          },
        },
        { id: "success", type: "echo", config: { message: "done" } },
      ],
    };

    const workflow = await makeWorkflow(def);
    const runId = await startWorkflowExecution(workflow, {}, registry);

    // After start: generate-question should be waiting (async task)
    let run = await getWorkflowRun(runId);
    expect(run!.status).toBe("waiting");

    // Simulate async task completion for generate-question (1st iteration)
    const genMeta1 = asyncTaskExecutor.lastMeta!;
    const output1 = JSON.stringify({ question: "What is 2+2?" });
    await completeTask(genMeta1.taskId, output1);
    eventBus.emit("task.completed", {
      taskId: genMeta1.taskId,
      output: output1,
      workflowRunId: runId,
      workflowRunStepId: genMeta1.stepId,
    });
    await waitForRunStatus(runId, "waiting", () => stepIsWaiting(runId, "review-question"));

    // Now review-question should be waiting for HITL approval
    run = await getWorkflowRun(runId);
    expect(run!.status).toBe("waiting");

    let steps = await getWorkflowRunStepsByRunId(runId);
    const reviewStep1 = steps.find((s) => s.nodeId === "review-question" && s.status === "waiting");
    expect(reviewStep1).toBeDefined();

    const requestId1 = hitlExecutor.lastRequestId!;

    // REJECT — should loop back to generate-question (async)
    await storeAnswer(requestId1, "rejected", null);
    eventBus.emit("approval.resolved", {
      requestId: requestId1,
      status: "rejected",
      responses: null,
      workflowRunId: runId,
      workflowRunStepId: reviewStep1!.id,
    });
    await waitForRunStatus(runId, "waiting", () =>
      stepIsWaiting(runId, "generate-question", genMeta1.stepId),
    );

    // After rejection: generate-question should be waiting again (2nd async task)
    run = await getWorkflowRun(runId);
    expect(run!.status).toBe("waiting");

    const genMeta2 = asyncTaskExecutor.lastMeta!;
    expect(genMeta2.stepId).not.toBe(genMeta1.stepId); // Different step

    // Simulate async task completion for generate-question (2nd iteration)
    const output2 = JSON.stringify({ question: "What is 3+3?" });
    await completeTask(genMeta2.taskId, output2);
    eventBus.emit("task.completed", {
      taskId: genMeta2.taskId,
      output: output2,
      workflowRunId: runId,
      workflowRunStepId: genMeta2.stepId,
    });
    await waitForRunStatus(runId, "waiting", () =>
      stepIsWaiting(runId, "review-question", reviewStep1!.id),
    );

    // KEY ASSERTION: review-question should be WAITING again (not auto-completed)
    // This is the bug: without the fix, findReadyNodes would skip review-question
    // because it was already completed in iteration 1, causing the run to complete
    // without ever pausing for HITL approval on the 2nd iteration.
    run = await getWorkflowRun(runId);
    expect(run!.status).toBe("waiting");

    steps = await getWorkflowRunStepsByRunId(runId);
    const reviewSteps = steps.filter((s) => s.nodeId === "review-question");
    expect(reviewSteps).toHaveLength(2); // Two iterations of review-question

    const reviewStep2 = reviewSteps.find((s) => s.status === "waiting");
    expect(reviewStep2).toBeDefined();

    const requestId2 = hitlExecutor.lastRequestId!;
    expect(requestId2).not.toBe(requestId1);

    // APPROVE — should go to success
    await storeAnswer(requestId2, "approved", { q1: true });
    eventBus.emit("approval.resolved", {
      requestId: requestId2,
      status: "approved",
      responses: { q1: true },
      workflowRunId: runId,
      workflowRunStepId: reviewStep2!.id,
    });
    await waitForRunStatus(runId, "completed");

    // Final state: completed
    run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");

    steps = await getWorkflowRunStepsByRunId(runId);
    const successSteps2 = steps.filter((s) => s.nodeId === "success");
    expect(successSteps2).toHaveLength(1);
    expect(successSteps2[0]!.status).toBe("completed");
  });
});
