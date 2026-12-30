import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import * as db from "../be/db";
import {
  closeDb,
  completeTask,
  createAgent,
  createWorkflow,
  getTaskByWorkflowRunStepId,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
} from "../be/db";
import { isInTransaction } from "../be/db-client";
import type { WorkflowDefinition, WorkflowNode } from "../types";
import * as engine from "../workflows/engine";
import { InProcessEventBus } from "../workflows/event-bus";
import { AgentTaskExecutor } from "../workflows/executors/agent-task";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorResult,
} from "../workflows/executors/base";
import { ForeachExecutor } from "../workflows/executors/foreach";
import { HumanInTheLoopExecutor } from "../workflows/executors/human-in-the-loop";
import { PropertyMatchExecutor } from "../workflows/executors/property-match";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { recoverIncompleteRuns } from "../workflows/recovery";
import {
  cancelWorkflowRun,
  finalizeOrWait,
  setupWorkflowResumeListener,
} from "../workflows/resume";
import { startRetryPoller, stopRetryPoller } from "../workflows/retry-poller";
import { hasOwedSuccessors } from "../workflows/successor-routing";
import { completeTaskStepAndResolveSuccessors } from "../workflows/task-step-routing";
import { interpolate } from "../workflows/template";

// One batch runs `quick` and `park` side by side. `park` dispatches an agent
// task and waits; `quick` completes at once and routes to `after`. The walk
// used to stop at the first waiting step and drop `after`, and the run still
// ended `completed` once the task finished.

const TEST_DB_PATH = `./test-workflow-parallel-park-${crypto.randomUUID()}.sqlite`;

/** Every executor call, as `runId:nodeId`. */
const calls: string[] = [];

/** Holds the next `after` execution open until released. */
let afterGate: { entered: (runId: string) => void; release: Promise<void> } | undefined;

class RecordExecutor extends BaseExecutor<
  typeof RecordExecutor.configSchema,
  typeof RecordExecutor.outputSchema
> {
  static readonly configSchema = z.object({});
  static readonly outputSchema = z.object({ node: z.string() });

  readonly type = "record";
  readonly mode = "instant" as const;
  readonly configSchema = RecordExecutor.configSchema;
  readonly outputSchema = RecordExecutor.outputSchema;

  protected async execute(
    _config: z.infer<typeof RecordExecutor.configSchema>,
    _context: Readonly<Record<string, unknown>>,
    meta: { runId: string; nodeId: string },
  ): Promise<ExecutorResult<z.infer<typeof RecordExecutor.outputSchema>>> {
    calls.push(`${meta.runId}:${meta.nodeId}`);
    if (meta.nodeId === "after" && afterGate) {
      const gate = afterGate;
      afterGate = undefined;
      gate.entered(meta.runId);
      await gate.release;
    }
    return { status: "success", output: { node: meta.nodeId } };
  }
}

type Parker = "agent-task" | "foreach";

let agentId: string;

beforeAll(async () => {
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  agentId = (await createAgent({ name: "Ada", status: "idle" })).id;
});

// A gate its test never reached must not hold the next test's `after`.
afterEach(() => {
  afterGate = undefined;
});

afterAll(async () => {
  closeDb();
  await removeDbFiles();
});

/**
 * `sweep` fans out to `quick` and `park`; `quick` routes to `after`. With
 * `join`, `park` routes to `after` too, optionally through extra record steps.
 */
function definition(parker: Parker, join: boolean, ...via: string[]): WorkflowDefinition {
  const park: WorkflowNode =
    parker === "agent-task"
      ? { id: "park", type: "agent-task", config: { agentId, template: "Fix it" } }
      : {
          id: "park",
          type: "foreach",
          config: {
            over: "{{trigger.items}}",
            itemKey: "id",
            body: {
              type: "agent-task",
              config: { agentId: "{{item.id}}", template: "Fix {{item.id}}" },
            },
          },
        };
  return {
    nodes: [
      { id: "sweep", type: "record", config: {}, next: ["quick", "park"] },
      { id: "quick", type: "record", config: {}, next: "after" },
      { ...park, ...(join ? { next: via[0] ?? "after" } : {}) },
      ...via.map((id, i) => ({ id, type: "record", config: {}, next: via[i + 1] ?? "after" })),
      { id: "after", type: "record", config: {} },
    ],
  };
}

function twoWaiters(...via: string[]) {
  const def = definition("agent-task", true, ...via);
  const quick = def.nodes.find((node) => node.id === "quick")!;
  quick.type = "agent-task";
  quick.config = { agentId, template: "Quick task" };
  return { def, park: def.nodes.find((node) => node.id === "park")! };
}

function conditionalJoin(target: string, expected: string) {
  const def = definition("agent-task", true, "match");
  const match = def.nodes.find((node) => node.id === "match")!;
  match.type = "property-match";
  match.config = { conditions: [{ field: "park.taskOutput", op: "eq", value: expected }] };
  match.next = { true: target };
  return { def, match };
}

function harness() {
  const bus = new InProcessEventBus();
  const deps: ExecutorDependencies = {
    db,
    eventBus: bus,
    interpolate: (template, ctx) => interpolate(template, ctx).result,
  };
  const registry = new ExecutorRegistry();
  registry.register(new ForeachExecutor(deps));
  registry.register(new AgentTaskExecutor(deps));
  registry.register(new HumanInTheLoopExecutor(deps));
  registry.register(new PropertyMatchExecutor(deps));
  registry.register(new RecordExecutor(deps));
  setupWorkflowResumeListener(bus, registry);
  return { bus, registry };
}

async function start(def: WorkflowDefinition, items: Array<{ id: string }>, h = harness()) {
  const workflow = await createWorkflow({
    name: `parallel-park-${crypto.randomUUID()}`,
    definition: def,
  });
  const runId = await engine.startWorkflowExecution(workflow, { items }, h.registry);
  return { ...h, runId };
}

const executions = (runId: string, nodeId: string) =>
  calls.filter((call) => call === `${runId}:${nodeId}`).length;

async function stepsOf(runId: string, nodeId: string) {
  return (await getWorkflowRunStepsByRunId(runId)).filter((step) => step.nodeId === nodeId);
}

const runStatus = async (runId: string) => (await getWorkflowRun(runId))?.status;

/** Miss the completion event and let the sweep resume the task. */
async function recoverTask(runId: string, nodeId: string, registry: ExecutorRegistry) {
  const [step] = await stepsOf(runId, nodeId);
  const task = await getTaskByWorkflowRunStepId(step!.id);
  await completeTask(task!.id, "done");
  await recoverIncompleteRuns(registry);
}

/** Split the live task handler at the checkpoint so a test can order sibling walks. */
async function claimTask(def: WorkflowDefinition, runId: string, nodeId: string) {
  const [step] = await stepsOf(runId, nodeId);
  const task = await getTaskByWorkflowRunStepId(step!.id);
  await completeTask(task!.id, nodeId);
  const ctx = (await getWorkflowRun(runId))!.context as Record<string, unknown>;
  const { successors, successorDebt } = await completeTaskStepAndResolveSuccessors(
    def,
    runId,
    step!,
    { taskId: task!.id, taskOutput: nodeId },
    ctx,
  );
  return { ctx, successors, successorDebt };
}

/** Complete every task the run dispatched, through the live resume listener. */
async function completeDispatchedTasks(runId: string, bus: InProcessEventBus): Promise<number> {
  let completed = 0;
  for (const step of await getWorkflowRunStepsByRunId(runId)) {
    const task = await getTaskByWorkflowRunStepId(step.id);
    if (!task) continue;
    await completeTask(task.id, "done");
    bus.emit("task.completed", {
      taskId: task.id,
      output: "done",
      workflowRunId: runId,
      workflowRunStepId: step.id,
    });
    completed++;
  }
  return completed;
}

describe("a node parks next to a completed sibling in one batch", () => {
  for (const parker of ["agent-task", "foreach"] as const) {
    test(`${parker}: the completed sibling's successor runs exactly once`, async () => {
      const { bus, registry, runId } = await start(definition(parker, false), [{ id: agentId }]);

      // The first walk runs `after` while `park` still waits on its task.
      expect(executions(runId, "after")).toBe(1);
      expect((await stepsOf(runId, "park")).map((step) => step.status)).toEqual(["waiting"]);
      expect(await runStatus(runId)).toBe("waiting");

      // A recovery sweep over the parked run starts nothing again.
      await recoverIncompleteRuns(registry);
      expect(executions(runId, "after")).toBe(1);
      expect(await runStatus(runId)).toBe("waiting");

      expect(await completeDispatchedTasks(runId, bus)).toBe(1);
      await waitFor(async () => (await runStatus(runId)) === "completed");
      await recoverIncompleteRuns(registry);

      expect(executions(runId, "after")).toBe(1);
      expect((await stepsOf(runId, "after")).map((step) => step.status)).toEqual(["completed"]);
      expect((await stepsOf(runId, "park")).map((step) => step.status)).toEqual(["completed"]);
      expect((await getWorkflowRun(runId))?.error).toBeFalsy();
    });

    test(`${parker}: a join downstream of both branches waits for the parked one`, async () => {
      const { bus, registry, runId } = await start(definition(parker, true), [{ id: agentId }]);

      expect(executions(runId, "quick")).toBe(1);
      expect(executions(runId, "after")).toBe(0);
      expect(await runStatus(runId)).toBe("waiting");

      await recoverIncompleteRuns(registry);
      expect(executions(runId, "after")).toBe(0);
      expect(await runStatus(runId)).toBe("waiting");

      expect(await completeDispatchedTasks(runId, bus)).toBe(1);
      await waitFor(async () => (await runStatus(runId)) === "completed");
      await recoverIncompleteRuns(registry);

      expect(executions(runId, "after")).toBe(1);
      expect((await stepsOf(runId, "after")).map((step) => step.status)).toEqual(["completed"]);
    });
  }

  test("a join behind an intermediate step waits for both inputs and runs once on resume", async () => {
    const { bus, registry, runId } = await start(definition("agent-task", true, "prepare"), []);
    expect(await runStatus(runId)).toBe("waiting");
    const beforeResume = executions(runId, "after");
    await recoverIncompleteRuns(registry);
    const afterSweep = executions(runId, "after");

    expect(await completeDispatchedTasks(runId, bus)).toBe(1);
    await waitFor(async () => (await runStatus(runId)) === "completed");
    await recoverIncompleteRuns(registry);
    expect([beforeResume, afterSweep, executions(runId, "after")]).toEqual([0, 0, 1]);
    expect((await stepsOf(runId, "after"))[0]?.input).toMatchObject({
      quick: { node: "quick" },
      prepare: { node: "prepare" },
    });
  });

  test("recovering a task waits for the other task's default port and unstarted steps", async () => {
    const { def, park } = twoWaiters("prepare", "finish");
    park.next = { default: "prepare" };
    const { registry, runId } = await start(def, []);

    await recoverTask(runId, "quick", registry);
    expect(executions(runId, "after")).toBe(0);
    await recoverTask(runId, "park", registry);
    expect(executions(runId, "after")).toBe(1);
    expect(await runStatus(runId)).toBe("completed");
  });

  test("approval recovery validates outside the claim and loses to cancellation", async () => {
    const def = definition("agent-task", true);
    const park = def.nodes.find((node) => node.id === "park")!;
    park.type = "human-in-the-loop";
    park.config = {
      title: "Review",
      questions: [{ id: "q1", type: "approval", label: "Approve?" }],
      approvers: { policy: "any" },
    };
    park.next = { approved: "after" };
    park.validation = {
      executor: "property-match",
      config: { conditions: [{ field: "park.status", op: "eq", value: "approved" }] },
      mustPass: true,
    };
    const { registry, runId } = await start(def, []);
    const [step] = await stepsOf(runId, "park");
    const approval = await db.getApprovalRequestByStepId(step!.id);
    await db.resolveApprovalRequest(approval!.id, { status: "approved" });

    // Pause the validator so a second sweep and a cancel land before its result.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const validator = registry.get("property-match");
    const validate = validator.run.bind(validator);
    const transactions: boolean[] = [];
    validator.run = async (input) => {
      transactions.push(isInTransaction());
      entered.resolve();
      if (transactions.length === 1) await release.promise;
      return validate(input);
    };
    const sweep = recoverIncompleteRuns(registry);
    try {
      await Promise.race([entered.promise, sweep]);
      expect(transactions).toEqual([false]);
      await recoverIncompleteRuns(registry);
      await cancelWorkflowRun(runId);
    } finally {
      release.resolve();
      await sweep;
    }
    expect(transactions).toEqual([false]);
    expect(await runStatus(runId)).toBe("cancelled");
    expect(executions(runId, "after")).toBe(0);
  });

  for (const [route, delivery] of [
    ["rejoin", "recovery"],
    ["leaf", "recovery"],
    ["unmapped", "recovery"],
    ["unmapped", "event"],
  ] as const) {
    test(`a join waits for approval and ignores the unselected port (${route} rejection, ${delivery})`, async () => {
      const { def, park } = twoWaiters("prepare", "finish");
      park.type = "human-in-the-loop";
      park.config = {
        title: "Review",
        questions: [{ id: "q1", type: "approval", label: "Approve?" }],
        approvers: { policy: "any" },
      };
      park.next = { approved: "prepare" };
      if (route !== "unmapped") {
        park.next.rejected = "reject";
        def.nodes.push({
          id: "reject",
          type: "record",
          config: {},
          next: route === "rejoin" ? "after" : undefined,
        });
      }
      const { bus, registry, runId } = await start(def, []);
      await recoverTask(runId, "quick", registry);
      const beforeAnswer = executions(runId, "after");
      const [step] = await stepsOf(runId, "park");
      const request = await db.getApprovalRequestByStepId(step!.id);
      await db.resolveApprovalRequest(request!.id, { status: "rejected" });
      if (delivery === "event") {
        bus.emit("approval.resolved", {
          requestId: request!.id,
          status: "rejected",
          workflowRunId: runId,
          workflowRunStepId: step!.id,
        });
        await waitFor(async () => (await runStatus(runId)) === "completed");
      } else {
        await recoverIncompleteRuns(registry);
      }
      expect([beforeAnswer, executions(runId, "after")]).toEqual([0, 1]);
      expect(executions(runId, "prepare")).toBe(0);
      expect(executions(runId, "finish")).toBe(0);
      expect(executions(runId, "reject")).toBe(route === "unmapped" ? 0 : 1);
      expect(await runStatus(runId)).toBe("completed");
    });
  }

  for (const route of ["leaf", "unmapped", "finish"] as const) {
    test(`a deferred join follows the synchronous condition after resume (${route})`, async () => {
      const { def, match } =
        route === "finish" ? conditionalJoin("finish", "done") : conditionalJoin("after", "skip");
      if (route === "leaf") {
        match.next = { true: "after", false: "leaf" };
        def.nodes.push({ id: "leaf", type: "record", config: {} });
      }
      if (route === "finish") {
        def.nodes.push({ id: "finish", type: "record", config: {}, next: "after" });
      }

      const { registry, runId } = await start(def, []);
      const beforeResume = executions(runId, "after");
      await recoverTask(runId, "park", registry);
      expect(await runStatus(runId)).toBe("completed");
      expect([beforeResume, executions(runId, "after")]).toEqual([0, 1]);
      expect(executions(runId, "leaf")).toBe(route === "leaf" ? 1 : 0);
      if (route === "finish") {
        expect((await stepsOf(runId, "after"))[0]?.input).toMatchObject({
          quick: { node: "quick" },
          finish: { node: "finish" },
        });
      }
    });
  }

  test.each([
    "no sibling",
    "leaf before polling",
    "leaf during handoff",
  ])("an unmapped retry releases the join (%s)", async (timing) => {
    const { def, match } = conditionalJoin("after", "skip");
    match.retry = { strategy: "static", maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 };
    if (timing !== "no sibling") {
      def.nodes[0]!.next = ["quick", "park", "other"];
      def.nodes.push({ id: "other", type: "agent-task", config: { agentId, template: "Other" } });
    }
    const { registry, runId } = await start(def, []);
    const first = spyOn(registry.get("property-match"), "run").mockResolvedValueOnce({
      status: "failed",
      error: "Retry this condition",
    });
    async function finishLeaf() {
      await claimTask(def, runId, "other");
      await finalizeOrWait(runId);
    }

    let restoreWalk: (() => void) | undefined;
    try {
      await recoverTask(runId, "park", registry);
      expect(executions(runId, "after")).toBe(0);
      if (timing === "leaf before polling") {
        await finishLeaf();
        expect(await runStatus(runId)).toBe("waiting");
      } else if (timing === "leaf during handoff") {
        const walk = engine.walkGraph;
        const spy = spyOn(engine, "walkGraph").mockImplementationOnce(async (...args) => {
          await finishLeaf();
          return walk(...args);
        });
        restoreWalk = () => spy.mockRestore();
      }
      startRetryPoller(registry, 10);
      await waitFor(
        async () =>
          (await stepsOf(runId, "match"))[0]?.status === "completed" &&
          !engine.isWorkflowRunActive(runId),
      );
    } finally {
      stopRetryPoller();
      restoreWalk?.();
      first.mockRestore();
    }
    if (timing !== "no sibling")
      expect((await stepsOf(runId, "other"))[0]?.status).toBe("completed");
    expect(hasOwedSuccessors(runId)).toBe(false);
    expect(await runStatus(runId)).toBe("completed");
    expect((await stepsOf(runId, "match"))[0]?.nextPort).toBe("false");
    expect(executions(runId, "after")).toBe(1);
  });

  test.each([
    "A",
    "Q",
    "parked Q",
  ])("the join inside a loop waits for both inputs (start via %s)", async (entry) => {
    const branch =
      entry === "parked Q"
        ? { type: "agent-task", config: { agentId, template: "Wait" } }
        : { type: "record", config: {} };
    const { registry, runId } = await start(
      {
        nodes: [
          { id: "start", type: "record", config: {}, next: [entry === "A" ? "A" : "Q", "B"] },
          ...(entry === "A" ? [] : [{ id: "Q", ...branch, next: "A" }]),
          {
            id: "A",
            type: "property-match",
            config: { conditions: [{ field: "D.taskOutput", op: "exists" }] },
            next: { false: "C", true: "exit" },
          },
          { id: "B", ...branch, next: "C" },
          { id: "C", type: "record", config: {}, next: "D" },
          { id: "D", type: "agent-task", config: { agentId, template: "Loop once" }, next: "A" },
          { id: "exit", type: "record", config: {} },
        ],
      },
      [],
    );

    if (entry === "parked Q") {
      await recoverTask(runId, "B", registry);
      expect(await stepsOf(runId, "C")).toHaveLength(0);
      expect(await stepsOf(runId, "D")).toHaveLength(0);
      await recoverTask(runId, "Q", registry);
    }
    expect(await runStatus(runId)).toBe("waiting");
    expect((await stepsOf(runId, "C"))[0]?.input).toMatchObject({
      A: { passed: false },
      B: entry === "parked Q" ? { taskOutput: "done" } : { node: "B" },
    });
    await recoverTask(runId, "D", registry);
    expect((await stepsOf(runId, "A")).map((step) => step.nextPort)).toEqual(["false", "true"]);
    expect(await stepsOf(runId, "D")).toHaveLength(1);
    expect(executions(runId, "exit")).toBe(1);
    expect(await runStatus(runId)).toBe("completed");
  });

  test.each([
    ["record", "success"],
    ["foreach", "success"],
    ["record", "validation halt"],
    ["record", "queued"],
    ["foreach", "queued"],
    ["record", "running"],
  ] as const)("overlapping resumes claim %s once (%s)", async (join, scenario) => {
    const def = definition("agent-task", true);
    def.nodes[0]!.next = ["quick", "park", "other"];
    def.nodes.push(
      {
        id: "other",
        type: "agent-task",
        config: { agentId, template: "Other" },
        next: join === "foreach" ? "choose" : "leaf",
      },
      { id: "leaf", type: "record", config: {} },
    );
    const after = def.nodes.find((node) => node.id === "after")!;
    const retry = scenario === "queued" || scenario === "running";
    if (scenario === "validation halt") {
      after.validation = {
        executor: "property-match",
        config: { conditions: [{ field: "after.node", op: "eq", value: "invalid" }] },
        mustPass: true,
      };
    }
    if (retry) after.retry = { strategy: "static", maxRetries: 1, baseDelayMs: 10, maxDelayMs: 10 };
    if (join === "foreach") {
      after.type = "foreach";
      after.config = { over: [{ id: "one" }], itemKey: "id", body: { type: "record", config: {} } };
      after.next = "notify";
      def.nodes.push(
        {
          id: "choose",
          type: "property-match",
          config: { conditions: [{ field: "other.taskOutput", op: "exists" }] },
          next: { true: "leaf" },
        },
        { id: "notify", type: "record", config: {} },
      );
    }
    const { registry, runId } = await start(def, []);
    async function claim(nodeId: string) {
      const { ctx, successors, successorDebt } = await claimTask(def, runId, nodeId);
      return () =>
        engine.walkGraph(def, runId, ctx, successors, registry, undefined, undefined, {
          successorDebt,
        });
    }

    // Commit park just as other reads the steps for its convergence check.
    // Keep park's own walk on hold until other has routed leaf.
    const walkOther = await claim("other");
    const executor = registry.get(join);
    const run = executor.run.bind(executor);
    const failure = retry
      ? spyOn(executor, "run").mockImplementation(async (input) =>
          input.meta.nodeId === "after" ? { status: "failed", error: "Retry join" } : run(input),
        )
      : undefined;
    let walkPark: (() => Promise<void>) | undefined;
    const readSteps = db.getWorkflowRunStepsByRunId;
    const spy = spyOn(db, "getWorkflowRunStepsByRunId");
    if (join === "foreach") spy.mockImplementationOnce(readSteps);
    spy.mockImplementationOnce(async (id) => {
      walkPark = await claim("park");
      return readSteps(id);
    });
    try {
      await walkOther();
    } finally {
      failure?.mockRestore();
      spy.mockRestore();
    }
    expect(executions(runId, "leaf")).toBe(1);
    if (!walkPark) throw new Error("The sibling never read the convergence snapshot");
    if (scenario === "running") {
      // Hold the retry inside the executor until the sibling has tried to claim it.
      const entered = Promise.withResolvers<string>();
      afterGate = { entered: entered.resolve, release: entered.promise.then(walkPark) };
    } else {
      await walkPark();
    }
    if (retry) {
      expect((await stepsOf(runId, "after")).map((s) => s.status)).toEqual(["failed"]);
      startRetryPoller(registry, 10);
      try {
        await waitFor(async () => (await runStatus(runId)) === "completed");
      } finally {
        stopRetryPoller();
      }
    }
    if (join === "foreach") {
      expect(executions(runId, "notify")).toBe(1);
      expect(executions(runId, "after#one")).toBe(1);
    } else {
      expect(executions(runId, "after")).toBe(1);
    }
    const steps = await stepsOf(runId, "after");
    expect(steps).toHaveLength(1);
    if (scenario === "validation halt") {
      expect(steps[0]).toMatchObject({ status: "failed", error: "Validation failed (mustPass)" });
      expect((await getWorkflowRun(runId))?.error).toContain("Partial failure");
    } else {
      expect(steps[0]?.status).toBe("completed");
    }
    expect(steps[0]?.input).toMatchObject({
      quick: { node: "quick" },
      park: { taskOutput: "park" },
    });
    expect(await runStatus(runId)).toBe("completed");
  });

  test("a live run can re-enter a failed foreach join with no queued retry", async () => {
    const def = definition("agent-task", true);
    const after = def.nodes.find((node) => node.id === "after")!;
    after.type = "foreach";
    after.config = { over: [{ id: "one" }], itemKey: "id", body: { type: "record", config: {} } };
    after.next = "notify";
    def.nodes.push({ id: "notify", type: "record", config: {} });
    const { registry, runId } = await start(def, []);
    const { ctx, successors, successorDebt } = await claimTask(def, runId, "park");

    // A previous attempt failed before dispatch. No poller owns the parent.
    const parent = await db.createWorkflowRunStep({
      id: crypto.randomUUID(),
      runId,
      nodeId: after.id,
      nodeType: after.type,
      idempotencyKey: `${runId}:after:0`,
    });
    await db.updateWorkflowRunStep(parent.id, { status: "failed", nextRetryAt: null });
    await engine.walkGraph(def, runId, ctx, successors, registry, undefined, undefined, {
      successorDebt,
    });

    expect(executions(runId, "after#one")).toBe(1);
    expect(executions(runId, "notify")).toBe(1);
    expect((await stepsOf(runId, "after")).map((s) => s.status)).toEqual(["failed", "completed"]);
    expect(await runStatus(runId)).toBe("completed");
  });

  test("a new loop iteration can run a step that failed validation on the prior input", async () => {
    const conditions = [{ field: "park.taskOutput", op: "exists" }];
    const { registry, runId } = await start(
      {
        nodes: [
          { id: "start", type: "record", config: {}, next: "fork" },
          { id: "fork", type: "record", config: {}, next: ["after", "check"] },
          {
            id: "after",
            type: "record",
            config: {},
            validation: { executor: "property-match", config: { conditions }, mustPass: true },
          },
          { id: "check", type: "property-match", config: { conditions }, next: { false: "park" } },
          {
            id: "park",
            type: "agent-task",
            config: { agentId, template: "Loop once" },
            next: "fork",
          },
        ],
      },
      [],
    );
    expect((await stepsOf(runId, "after")).map((s) => s.status)).toEqual(["failed"]);
    await recoverTask(runId, "park", registry);
    expect(executions(runId, "after")).toBe(2);
    expect((await stepsOf(runId, "after")).map((s) => s.status)).toEqual(["failed", "completed"]);
    expect(await runStatus(runId)).toBe("completed");
  });

  test("a validation halt releases the successful branch's deferred join", async () => {
    const def = definition("agent-task", true, "prepare", "finish");
    def.nodes.find((node) => node.id === "prepare")!.validation = {
      executor: "property-match",
      config: { conditions: [{ field: "prepare.node", op: "eq", value: "invalid" }] },
      mustPass: true,
    };
    const { registry, runId } = await start(def, []);
    expect(executions(runId, "after")).toBe(0);
    await recoverTask(runId, "park", registry);
    expect((await getWorkflowRun(runId))?.error).toContain("Partial failure");
    expect(executions(runId, "finish")).toBe(0);
    expect(executions(runId, "after")).toBe(1);
  });

  test("a longer synchronous branch supplies its last output before the join", async () => {
    const { runId } = await start(definition("foreach", true, "prepare", "finish"), []);
    expect(await runStatus(runId)).toBe("completed");
    expect(executions(runId, "after")).toBe(1);
    expect((await stepsOf(runId, "after"))[0]?.input).toMatchObject({ finish: { node: "finish" } });
  });

  test("the task completing while the successor still executes finalizes the run once", async () => {
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    afterGate = { entered: entered.resolve, release: release.promise };
    const h = harness();
    const walk = start(definition("agent-task", false), [{ id: agentId }], h);

    // `after` is in flight in the first walk when the parked task completes.
    const runId = await entered.promise;
    expect(await completeDispatchedTasks(runId, h.bus)).toBe(1);
    await waitFor(async () => (await stepsOf(runId, "park"))[0]?.status === "completed");
    expect(await runStatus(runId)).not.toBe("completed");

    release.resolve();
    await walk;
    await waitFor(async () => (await runStatus(runId)) === "completed");
    expect(executions(runId, "after")).toBe(1);
    expect((await stepsOf(runId, "after")).map((step) => step.status)).toEqual(["completed"]);
  });

  test("the task completing before the successor has a step row still runs the successor once", async () => {
    const h = harness();
    const readSteps = db.getWorkflowRunStepsByRunId;
    let interleaved = false;
    // Complete the parked task inside the walk's read between the batch and
    // `after`: `quick` is done, `park` waits, `after` has no step row yet.
    const spy = spyOn(db, "getWorkflowRunStepsByRunId").mockImplementation(async (runId) => {
      const steps = await readSteps(runId);
      const status = (nodeId: string) => steps.find((step) => step.nodeId === nodeId)?.status;
      if (
        !interleaved &&
        !isInTransaction() &&
        status("quick") === "completed" &&
        status("park") === "waiting" &&
        !status("after")
      ) {
        interleaved = true;
        expect(await completeDispatchedTasks(runId, h.bus)).toBe(1);
        await waitFor(async () => (await readSteps(runId)).every((s) => s.status === "completed"));
        // The resume has no successor to route: let its finalizer settle.
        await Bun.sleep(50);
      }
      return steps;
    });
    try {
      const { runId } = await start(definition("agent-task", false), [{ id: agentId }], h);
      expect(interleaved).toBe(true);

      await waitFor(async () => (await runStatus(runId)) === "completed");
      expect(executions(runId, "after")).toBe(1);
      expect((await stepsOf(runId, "after")).map((step) => step.status)).toEqual(["completed"]);
      expect((await stepsOf(runId, "park")).map((step) => step.status)).toEqual(["completed"]);
    } finally {
      spy.mockRestore();
    }
  });

  test("control: with no item the foreach does not park and the run completes in one walk", async () => {
    const { runId } = await start(definition("foreach", false), []);

    expect(await runStatus(runId)).toBe("completed");
    expect(executions(runId, "after")).toBe(1);
    expect((await stepsOf(runId, "after")).map((step) => step.status)).toEqual(["completed"]);
  });
});

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for workflow state");
}

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await unlink(TEST_DB_PATH + suffix).catch(() => {});
  }
}
