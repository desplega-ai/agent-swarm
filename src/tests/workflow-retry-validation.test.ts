import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import {
  closeDb,
  createWorkflow,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
} from "../be/db";
import type { Workflow, WorkflowDefinition } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { workflowEventBus } from "../workflows/event-bus";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorResult,
} from "../workflows/executors/base";
import { PropertyMatchExecutor } from "../workflows/executors/property-match";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { startRetryPoller, stopRetryPoller } from "../workflows/retry-poller";
import { interpolate } from "../workflows/template";
import { waitForRunStatus, waitUntil } from "./workflow-wait";

const TEST_DB_PATH = "./test-workflow-retry-validation.sqlite";

// ─── Test Executors ──────────────────────────────────────────

/**
 * Executor that always succeeds with a numeric result.
 * Used as the "main" executor whose output gets validated.
 */
class NumberExecutor extends BaseExecutor<
  typeof NumberExecutor.schema,
  typeof NumberExecutor.outSchema
> {
  static readonly schema = z.object({ value: z.number() });
  static readonly outSchema = z.object({ result: z.number() });

  readonly type = "number-gen";
  readonly mode = "instant" as const;
  readonly configSchema = NumberExecutor.schema;
  readonly outputSchema = NumberExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof NumberExecutor.schema>,
  ): Promise<ExecutorResult<z.infer<typeof NumberExecutor.outSchema>>> {
    return { status: "success", output: { result: config.value } };
  }
}

/**
 * NumberExecutor that also emits `nextPort: "success"`, like `script` / `swarm-script`.
 */
class SuccessPortNumberExecutor extends NumberExecutor {
  override readonly type = "success-port-number";

  protected override async execute(
    config: z.infer<typeof NumberExecutor.schema>,
  ): Promise<ExecutorResult<z.infer<typeof NumberExecutor.outSchema>>> {
    return { status: "success", output: { result: config.value }, nextPort: "success" };
  }
}

/**
 * Validate executor stub that checks if the target node's result is > 50.
 * Returns { pass: true } or { pass: false, reason: string }.
 */
let validateCallCount = 0;
let validateAlwaysPass = false;

class ValidateStubExecutor extends BaseExecutor<
  typeof ValidateStubExecutor.schema,
  typeof ValidateStubExecutor.outSchema
> {
  static readonly schema = z.object({
    targetNodeId: z.string().optional(),
    prompt: z.string().optional(),
  });
  static readonly outSchema = z.object({
    pass: z.boolean(),
    reason: z.string().optional(),
  });

  readonly type = "validate";
  readonly mode = "instant" as const;
  readonly configSchema = ValidateStubExecutor.schema;
  readonly outputSchema = ValidateStubExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof ValidateStubExecutor.schema>,
    context: Readonly<Record<string, unknown>>,
  ): Promise<ExecutorResult<z.infer<typeof ValidateStubExecutor.outSchema>>> {
    validateCallCount++;

    if (validateAlwaysPass) {
      return { status: "success", output: { pass: true } };
    }

    // Check the target node's output
    const targetId = config.targetNodeId;
    if (targetId && context[targetId]) {
      const output = context[targetId] as { result?: number };
      if (output.result !== undefined && output.result > 50) {
        return { status: "success", output: { pass: true } };
      }
    }

    return {
      status: "success",
      output: { pass: false, reason: "Value is not > 50" },
    };
  }
}

// ─── Mock Dependencies ───────────────────────────────────────

import * as db from "../be/db";

const mockDeps: ExecutorDependencies = {
  db: db as typeof import("../be/db"),
  eventBus: workflowEventBus,
  interpolate: (template, ctx) => interpolate(template, ctx).result,
};

function createTestRegistry(): ExecutorRegistry {
  const registry = new ExecutorRegistry();
  registry.register(new NumberExecutor(mockDeps));
  registry.register(new ValidateStubExecutor(mockDeps));
  registry.register(new SuccessPortNumberExecutor(mockDeps));
  return registry;
}

let workflowCounter = 0;
const createdWorkflowIds: string[] = [];

async function makeWorkflow(
  def: WorkflowDefinition,
  overrides?: Partial<Workflow>,
): Promise<Workflow> {
  workflowCounter++;
  const workflow = await createWorkflow({
    name: `test-retry-val-${workflowCounter}-${Date.now()}`,
    definition: def,
  });
  createdWorkflowIds.push(workflow.id);
  return { ...workflow, ...overrides };
}

// ─── Setup / Teardown ────────────────────────────────────────

let registry: ExecutorRegistry;

beforeAll(async () => {
  try {
    await unlink(TEST_DB_PATH);
  } catch {}
  initDb(TEST_DB_PATH);
  registry = createTestRegistry();
});

afterAll(async () => {
  stopRetryPoller();
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

// ─── Tests ───────────────────────────────────────────────────

describe("Workflow validation and retries", () => {
  test("a retried node and its validator both resolve declared input aliases", async () => {
    const retryRegistry = createTestRegistry();
    const matcher = new PropertyMatchExecutor(mockDeps);
    retryRegistry.register(matcher);
    const verdict = { field: "review.verdict", op: "eq", value: "continue" };
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "check",
          type: "property-match",
          inputs: { review: "trigger.review" },
          config: { conditions: [verdict] },
          retry: { strategy: "static", maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 },
          validation: {
            executor: "property-match",
            config: { conditions: [verdict, { field: "check.passed", op: "eq", value: true }] },
            mustPass: true,
          },
          next: { true: "successor" },
        },
        { id: "successor", type: "number-gen", config: { value: 1 } },
      ],
    });
    const firstAttempt = spyOn(matcher, "run").mockRejectedValueOnce(new Error("transient"));
    try {
      const runId = await startWorkflowExecution(
        workflow,
        { review: { verdict: "continue" } },
        retryRegistry,
      );
      expect((await getWorkflowRunStepsByRunId(runId))[0]?.nextRetryAt).toBeTruthy();
      startRetryPoller(retryRegistry, 5);
      await waitUntil(
        async () => {
          const run = await getWorkflowRun(runId);
          return run?.status === "completed" || run?.status === "failed";
        },
        () => "The retry did not settle",
      );
      expect((await getWorkflowRun(runId))?.status).toBe("completed");
      expect((await getWorkflowRunStepsByRunId(runId)).map((step) => step.nodeId)).toContain(
        "successor",
      );
    } finally {
      stopRetryPoller();
      firstAttempt.mockRestore();
    }
  });

  test("validation failure on retry exhausts the retry policy", async () => {
    validateCallCount = 0;
    validateAlwaysPass = false;

    // Node produces value=10 (always < 50, so validation always fails)
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "n1",
          type: "number-gen",
          config: { value: 10 },
          validation: {
            executor: "validate",
            config: { prompt: "Is result > 50?" },
            mustPass: true,
            retry: {
              strategy: "static",
              maxRetries: 2,
              baseDelayMs: 10,
              maxDelayMs: 10,
            },
          },
        },
      ],
    });

    const runId = await startWorkflowExecution(workflow, {}, registry);

    // First execution: step succeeds, but validation fails → retry scheduled
    const steps1 = await getWorkflowRunStepsByRunId(runId);
    const step1 = steps1.find((s) => s.nodeId === "n1")!;
    expect(step1.status).toBe("failed");
    expect(step1.nextRetryAt).toBeTruthy();
    // Validation was called during the initial execution
    expect(validateCallCount).toBe(1);

    // Run the poller until the run fails (validation always fails, retries exhausted)
    startRetryPoller(registry, 10);
    try {
      await waitForRunStatus(runId, "failed");
    } finally {
      stopRetryPoller();
    }

    const [exhausted] = await getWorkflowRunStepsByRunId(runId);
    expect(exhausted?.retryCount).toBe(2);
    expect(exhausted?.nextRetryAt).toBeUndefined();
    expect(validateCallCount).toBe(3);
  });

  test('retried script-like node routes to "pass" once validation passes', async () => {
    validateCallCount = 0;
    validateAlwaysPass = false;

    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "n1",
          type: "success-port-number",
          config: { value: 10 },
          next: { pass: "on-pass", fail: "on-fail" },
          validation: {
            executor: "validate",
            config: { prompt: "Is result > 50?" },
            mustPass: true,
            retry: { strategy: "static", maxRetries: 2, baseDelayMs: 10, maxDelayMs: 10 },
          },
        },
        { id: "on-pass", type: "number-gen", config: { value: 1 } },
        { id: "on-fail", type: "number-gen", config: { value: 2 } },
      ],
    });

    const runId = await startWorkflowExecution(workflow, {}, registry);
    const initial = (await getWorkflowRunStepsByRunId(runId)).find((s) => s.nodeId === "n1")!;
    expect(initial.status).toBe("failed");
    expect(initial.nextRetryAt).toBeTruthy();

    validateAlwaysPass = true;
    startRetryPoller(registry, 10);
    try {
      await waitForRunStatus(runId, "completed");
    } finally {
      stopRetryPoller();
      validateAlwaysPass = false;
    }

    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);
    expect(steps.find((s) => s.nodeId === "n1")!.nextPort).toBe("pass");
    expect(nodeIds).toContain("on-pass");
    expect(nodeIds).not.toContain("on-fail");
  });

  test("initial mandatory validation failure fails the step and run without retry", async () => {
    validateCallCount = 0;
    validateAlwaysPass = false;

    // Node produces value=10 (< 50), validation fails.
    // mustPass=true but NO retry config → halt
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "n1",
          type: "number-gen",
          config: { value: 10 },
          validation: {
            executor: "validate",
            config: { prompt: "Is result > 50?" },
            mustPass: true,
            // No retry → halts
          },
        },
      ],
    });

    const runId = await startWorkflowExecution(workflow, {}, registry);

    // Should fail immediately (halt, no retry)
    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("failed");

    const steps = await getWorkflowRunStepsByRunId(runId);
    const step = steps.find((s) => s.nodeId === "n1")!;
    expect(step.status).toBe("failed");
    expect(step.nextRetryAt).toBeFalsy();
  });
});
