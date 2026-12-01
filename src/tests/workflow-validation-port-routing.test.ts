import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import {
  closeDb,
  createWorkflow,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
} from "../be/db";
import type { Workflow, WorkflowDefinition, WorkflowNode } from "../types";
import { loadCompletedStepRouting } from "../workflows/completed-step-routing";
import { startWorkflowExecution } from "../workflows/engine";
import { workflowEventBus } from "../workflows/event-bus";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorResult,
} from "../workflows/executors/base";
import { CodeMatchExecutor } from "../workflows/executors/code-match";
import { PropertyMatchExecutor } from "../workflows/executors/property-match";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { interpolate } from "../workflows/template";

const TEST_DB_PATH = "./test-workflow-validation-port-routing.sqlite";

// ─── Test Executors ──────────────────────────────────────────

/**
 * Executor that returns a configurable object as output.
 * Used to produce output that property-match can validate.
 */
class ObjectOutputExecutor extends BaseExecutor<
  typeof ObjectOutputExecutor.schema,
  typeof ObjectOutputExecutor.outSchema
> {
  static readonly schema = z.object({ approved: z.boolean() });
  static readonly outSchema = z.object({ approved: z.boolean() });

  readonly type = "object-output";
  readonly mode = "instant" as const;
  readonly configSchema = ObjectOutputExecutor.schema;
  readonly outputSchema = ObjectOutputExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof ObjectOutputExecutor.schema>,
  ): Promise<ExecutorResult<z.infer<typeof ObjectOutputExecutor.outSchema>>> {
    return { status: "success", output: { approved: config.approved } };
  }
}

/**
 * Mimics the `script` / `swarm-script` executors: always emits `nextPort: "success"`.
 */
class SuccessPortExecutor extends BaseExecutor<
  typeof SuccessPortExecutor.schema,
  typeof SuccessPortExecutor.outSchema
> {
  static readonly schema = z.object({ approved: z.boolean() });
  static readonly outSchema = z.object({ approved: z.boolean() });

  readonly type = "success-port";
  readonly mode = "instant" as const;
  readonly configSchema = SuccessPortExecutor.schema;
  readonly outputSchema = SuccessPortExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof SuccessPortExecutor.schema>,
  ): Promise<ExecutorResult<z.infer<typeof SuccessPortExecutor.outSchema>>> {
    return { status: "success", output: { approved: config.approved }, nextPort: "success" };
  }
}

/**
 * Executor that mimics an agent-task review output shape.
 * Used for regression coverage around aliased property-match fields.
 */
class ReviewOutputExecutor extends BaseExecutor<
  typeof ReviewOutputExecutor.schema,
  typeof ReviewOutputExecutor.outSchema
> {
  static readonly schema = z.object({ verdict: z.string() });
  static readonly outSchema = z.object({ taskOutput: z.object({ verdict: z.string() }) });

  readonly type = "review-output";
  readonly mode = "instant" as const;
  readonly configSchema = ReviewOutputExecutor.schema;
  readonly outputSchema = ReviewOutputExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof ReviewOutputExecutor.schema>,
  ): Promise<ExecutorResult<z.infer<typeof ReviewOutputExecutor.outSchema>>> {
    return { status: "success", output: { taskOutput: { verdict: config.verdict } } };
  }
}

/**
 * Terminal executor that just succeeds. Used for leaf nodes.
 */
class NoopExecutor extends BaseExecutor<typeof NoopExecutor.schema, typeof NoopExecutor.outSchema> {
  static readonly schema = z.object({});
  static readonly outSchema = z.object({ done: z.boolean() });

  readonly type = "noop";
  readonly mode = "instant" as const;
  readonly configSchema = NoopExecutor.schema;
  readonly outputSchema = NoopExecutor.outSchema;

  protected async execute(): Promise<ExecutorResult<z.infer<typeof NoopExecutor.outSchema>>> {
    return { status: "success", output: { done: true } };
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
  registry.register(new ObjectOutputExecutor(mockDeps));
  registry.register(new ReviewOutputExecutor(mockDeps));
  registry.register(new SuccessPortExecutor(mockDeps));
  registry.register(new NoopExecutor(mockDeps));
  registry.register(new CodeMatchExecutor(mockDeps));
  registry.register(new PropertyMatchExecutor(mockDeps));
  return registry;
}

let workflowCounter = 0;

function makeWorkflow(def: WorkflowDefinition): Promise<Workflow> {
  workflowCounter++;
  return createWorkflow({
    name: `test-val-port-routing-${workflowCounter}-${Date.now()}`,
    definition: def,
  });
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
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

// ─── Tests ───────────────────────────────────────────────────

describe("Validation Port Routing", () => {
  /**
   * Regression test for: when a node has record-based `next` (pass/fail ports)
   * and validation with `mustPass: false`, only the matching port should be activated.
   * Previously, all ports were activated because `result.nextPort` was never set.
   */

  function makePortRoutingWorkflow(approved: boolean): WorkflowDefinition {
    return {
      nodes: [
        {
          id: "check",
          type: "object-output",
          config: { approved },
          next: { pass: "on-pass", fail: "on-fail" },
          validation: {
            executor: "property-match",
            config: {
              conditions: [{ field: "check.approved", op: "eq", value: true }],
            },
            mustPass: false,
          },
        },
        {
          id: "on-pass",
          type: "noop",
          config: {},
        },
        {
          id: "on-fail",
          type: "noop",
          config: {},
        },
      ],
    };
  }

  test("validation passes → only 'pass' port successor is created", async () => {
    const workflow = await makeWorkflow(makePortRoutingWorkflow(true));
    const runId = await startWorkflowExecution(workflow, {}, registry);

    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);

    // "check" should be completed, "on-pass" should exist, "on-fail" should NOT
    expect(nodeIds).toContain("check");
    expect(nodeIds).toContain("on-pass");
    expect(nodeIds).not.toContain("on-fail");

    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");
  });

  test("validation fails (mustPass: false) → only 'fail' port successor is created", async () => {
    const workflow = await makeWorkflow(makePortRoutingWorkflow(false));
    const runId = await startWorkflowExecution(workflow, {}, registry);

    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);

    // "check" should be completed, "on-fail" should exist, "on-pass" should NOT
    expect(nodeIds).toContain("check");
    expect(nodeIds).toContain("on-fail");
    expect(nodeIds).not.toContain("on-pass");

    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");
  });

  test("string-based next is unaffected by validation port routing", async () => {
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "check",
          type: "object-output",
          config: { approved: false },
          next: "successor",
          validation: {
            executor: "property-match",
            config: {
              conditions: [{ field: "check.approved", op: "eq", value: true }],
            },
            mustPass: false,
          },
        },
        {
          id: "successor",
          type: "noop",
          config: {},
        },
      ],
    });

    const runId = await startWorkflowExecution(workflow, {}, registry);
    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);

    expect(nodeIds).toContain("check");
    expect(nodeIds).toContain("successor");

    const run = await getWorkflowRun(runId);
    expect(run!.status).toBe("completed");
  });

  test("property-match node resolves fields through node.inputs aliases", async () => {
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "review-step",
          type: "object-output",
          config: { approved: true },
          next: "check",
        },
        {
          id: "check",
          type: "property-match",
          inputs: { review: "review-step" },
          config: {
            conditions: [{ field: "review.approved", op: "eq", value: true }],
          },
          next: { true: "on-pass", false: "on-fail" },
        },
        {
          id: "on-pass",
          type: "noop",
          config: {},
        },
        {
          id: "on-fail",
          type: "noop",
          config: {},
        },
      ],
    });

    const runId = await startWorkflowExecution(workflow, {}, registry);
    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);

    expect(nodeIds).toContain("check");
    expect(nodeIds).toContain("on-pass");
    expect(nodeIds).not.toContain("on-fail");
  });

  test("property-match node keeps raw context path fallback with node.inputs present", async () => {
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "review-step",
          type: "object-output",
          config: { approved: true },
          next: "check",
        },
        {
          id: "check",
          type: "property-match",
          inputs: { review: "review-step" },
          config: {
            conditions: [{ field: "review-step.approved", op: "eq", value: true }],
          },
          next: { true: "on-pass", false: "on-fail" },
        },
        {
          id: "on-pass",
          type: "noop",
          config: {},
        },
        {
          id: "on-fail",
          type: "noop",
          config: {},
        },
      ],
    });

    const runId = await startWorkflowExecution(workflow, {}, registry);
    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);

    expect(nodeIds).toContain("on-pass");
    expect(nodeIds).not.toContain("on-fail");
  });

  test("property-match handles DES-294 review.taskOutput.verdict alias shape", async () => {
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "review-step",
          type: "review-output",
          config: { verdict: "continue" },
          next: "halt-check",
        },
        {
          id: "halt-check",
          type: "property-match",
          inputs: { review: "review-step" },
          config: {
            conditions: [{ field: "review.taskOutput.verdict", op: "eq", value: "continue" }],
          },
          next: { true: "continue-flow", false: "false-halt" },
        },
        {
          id: "continue-flow",
          type: "noop",
          config: {},
        },
        {
          id: "false-halt",
          type: "noop",
          config: {},
        },
      ],
    });

    const runId = await startWorkflowExecution(workflow, {}, registry);
    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);

    expect(nodeIds).toContain("continue-flow");
    expect(nodeIds).not.toContain("false-halt");
  });

  test("property-match validation resolves fields through node.inputs aliases", async () => {
    const workflow = await makeWorkflow({
      nodes: [
        {
          id: "check",
          type: "object-output",
          inputs: { review: "trigger.review" },
          config: { approved: true },
          next: "after-check",
          validation: {
            executor: "property-match",
            config: {
              conditions: [{ field: "review.taskOutput.verdict", op: "eq", value: "continue" }],
            },
            mustPass: true,
          },
        },
        {
          id: "after-check",
          type: "noop",
          config: {},
        },
      ],
    });

    const runId = await startWorkflowExecution(
      workflow,
      { review: { taskOutput: { verdict: "continue" } } },
      registry,
    );
    const steps = await getWorkflowRunStepsByRunId(runId);
    const nodeIds = steps.map((s) => s.nodeId);
    const run = await getWorkflowRun(runId);

    expect(run!.status).toBe("completed");
    expect(nodeIds).toContain("check");
    expect(nodeIds).toContain("after-check");
  });
});

describe("Validation port routing when the executor emits its own port", () => {
  function makeScriptLikeWorkflow(
    approved: boolean,
    next: WorkflowNode["next"],
    withValidation = true,
  ): WorkflowDefinition {
    return {
      nodes: [
        {
          id: "check",
          type: "success-port",
          config: { approved },
          next,
          ...(withValidation
            ? {
                validation: {
                  executor: "property-match",
                  config: {
                    conditions: [{ field: "check.approved", op: "eq", value: true }],
                  },
                  mustPass: false,
                },
              }
            : {}),
        },
        { id: "on-pass", type: "noop", config: {} },
        { id: "on-fail", type: "noop", config: {} },
        { id: "on-success", type: "noop", config: {} },
      ],
    };
  }

  async function runAndCollect(def: WorkflowDefinition) {
    const workflow = await makeWorkflow(def);
    const runId = await startWorkflowExecution(workflow, {}, registry);
    const steps = await getWorkflowRunStepsByRunId(runId);
    return { workflow, runId, steps, nodeIds: steps.map((s) => s.nodeId) };
  }

  test("an empty code-match port selects a single edge on execution and recovery", async () => {
    const { workflow, runId, nodeIds } = await runAndCollect({
      nodes: [
        {
          id: "check",
          type: "code-match",
          config: { code: '() => ""', outputPorts: ["", "right"] },
          next: { "": "chosen", right: "unintended" },
        },
        { id: "chosen", type: "noop", config: {} },
        { id: "unintended", type: "noop", config: {} },
      ],
    });
    expect(nodeIds.sort()).toEqual(["check", "chosen"]);
    const { activeEdges } = await loadCompletedStepRouting(
      workflow.definition,
      runId,
      new Set(["check"]),
    );
    expect([...activeEdges]).toEqual(["check→chosen"]);
  });

  test('script-like node + validation pass → "pass" port, checkpointed for resume', async () => {
    const { workflow, runId, steps, nodeIds } = await runAndCollect(
      makeScriptLikeWorkflow(true, { pass: "on-pass", fail: "on-fail" }),
    );

    expect(nodeIds).toContain("on-pass");
    expect(nodeIds).not.toContain("on-fail");
    expect(steps.find((s) => s.nodeId === "check")!.nextPort).toBe("pass");

    // Recovery / resume rebuild active edges from the checkpointed nextPort.
    const { activeEdges } = await loadCompletedStepRouting(
      workflow.definition,
      runId,
      new Set(["check"]),
    );
    expect([...activeEdges]).toEqual(["check→on-pass"]);
  });

  test('script-like node + validation fail (mustPass: false) → "fail" port', async () => {
    const { steps, nodeIds } = await runAndCollect(
      makeScriptLikeWorkflow(false, { pass: "on-pass", fail: "on-fail" }),
    );

    expect(nodeIds).toContain("on-fail");
    expect(nodeIds).not.toContain("on-pass");
    expect(steps.find((s) => s.nodeId === "check")!.nextPort).toBe("fail");
  });

  test("executor port that is a key of next stays authoritative over validation", async () => {
    const { steps, nodeIds } = await runAndCollect(
      makeScriptLikeWorkflow(false, { success: "on-success", fail: "on-fail" }),
    );

    expect(nodeIds).toContain("on-success");
    expect(nodeIds).not.toContain("on-fail");
    expect(steps.find((s) => s.nodeId === "check")!.nextPort).toBe("success");
  });

  test("node without validation keeps the executor port", async () => {
    const { steps, nodeIds } = await runAndCollect(
      makeScriptLikeWorkflow(true, { pass: "on-pass", fail: "on-fail" }, false),
    );

    expect(nodeIds).not.toContain("on-pass");
    expect(nodeIds).not.toContain("on-fail");
    expect(steps.find((s) => s.nodeId === "check")!.nextPort).toBe("success");
  });
});
