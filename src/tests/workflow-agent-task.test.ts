import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createWorkflow,
  createWorkflowRun,
  createWorkflowRunStep,
  getTaskById,
  initDb,
  startTask,
} from "../be/db";
import type { ExecutorMeta } from "../types";
import { AgentTaskExecutor } from "../workflows/executors/agent-task";
import type { ExecutorDependencies } from "../workflows/executors/base";

const TEST_DB_PATH = "./test-workflow-agent-task.sqlite";

// ─── Mock Dependencies ───────────────────────────────────────

const mockDeps: ExecutorDependencies = {
  db: null as unknown as typeof import("../be/db"),
  eventBus: { emit: () => {}, on: () => {}, off: () => {} },
  interpolate: (template: string, ctx: Record<string, unknown>) => {
    return template.replace(/\{\{([^}]+)\}\}/g, (_match, path: string) => {
      const keys = path.trim().split(".");
      let value: unknown = ctx;
      for (const key of keys) {
        if (value == null || typeof value !== "object") return "";
        value = (value as Record<string, unknown>)[key];
      }
      if (value == null) return "";
      return typeof value === "object" ? JSON.stringify(value) : String(value);
    });
  },
};

// IDs for workflow prerequisites (set in beforeAll)
let workflowId: string;
let runId: string;

// ─── Setup / Teardown ────────────────────────────────────────

beforeAll(async () => {
  try {
    await unlink(TEST_DB_PATH);
  } catch {
    // File doesn't exist
  }
  initDb(TEST_DB_PATH);

  // Wire up real DB as dependency after init
  const db = await import("../be/db");
  (mockDeps as { db: typeof import("../be/db") }).db = db;

  // Create prerequisite workflow records for FK constraints
  const wf = await createWorkflow({
    name: "test-workspace-scoping",
    definition: { nodes: [], edges: [] },
  });
  workflowId = wf.id;

  const run = await createWorkflowRun({ id: crypto.randomUUID(), workflowId: wf.id });
  runId = run.id;
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {
      // File may not exist
    }
  }
});

// ─── Tests ───────────────────────────────────────────────────

describe("AgentTaskExecutor — workspace scoping", () => {
  test.each([
    undefined,
    "skill",
  ] as const)("execute() forwards workspace fields and routing provenance for %s", async (routingReason) => {
    const executor = new AgentTaskExecutor(mockDeps);
    const worker = await createAgent({
      name: "Pinned workflow worker",
      isLead: false,
      status: "idle",
    });
    const config = {
      agentId: worker.id,
      routingReason,
      template: "List files in workspace",
      dir: "/workspace/repos/agent-swarm",
      vcsRepo: "desplega-ai/agent-swarm",
      model: "sonnet",
    };
    const step = await createWorkflowRunStep({
      id: crypto.randomUUID(),
      runId,
      nodeId: `routing-${routingReason ?? "default"}`,
      nodeType: "agent-task",
    });
    const meta: ExecutorMeta = {
      runId,
      stepId: step.id,
      nodeId: step.nodeId,
      workflowId,
      dryRun: false,
    };

    const result = await executor.run({ config, context: {}, meta });

    expect(result.status).toBe("success");
    const taskId = (result as { correlationId?: string }).correlationId;
    expect(taskId).toBeDefined();

    const task = await getTaskById(taskId!);
    expect(task).toBeDefined();
    expect(task!.dir).toBe("/workspace/repos/agent-swarm");
    expect(task!.vcsRepo).toBe("desplega-ai/agent-swarm");
    expect(task!.model).toBeUndefined();
    expect(task!.modelTier).toBe("regular");
    expect(task!.source).toBe("workflow");
    expect(task!.agentId).toBe(worker.id);
    expect(task!.routingReason).toBe(routingReason ?? "human_pinned");
    expect(task!.routingSource).toBe(routingReason ? "declared" : "engine_default");
  });

  test("parallel tasks of one run get no sibling block and no sibling parent", async () => {
    const executor = new AgentTaskExecutor(mockDeps);
    const worker = await createAgent({ name: "Foreach worker", isLead: false, status: "idle" });
    const run = await createWorkflowRun({ id: crypto.randomUUID(), workflowId });
    const runChild = async (nodeId: string) => {
      const step = await createWorkflowRunStep({
        id: crypto.randomUUID(),
        runId: run.id,
        nodeId,
        nodeType: "agent-task",
      });
      const result = await executor.run({
        config: { agentId: worker.id, template: `Review ${nodeId}` },
        context: {},
        meta: { runId: run.id, stepId: step.id, nodeId, workflowId, dryRun: false },
      });
      return (await getTaskById((result as { correlationId: string }).correlationId))!;
    };

    const first = await runChild("item-0");
    await startTask(first.id);
    const second = await runChild("item-1");

    expect(second.contextKey).toBe(first.contextKey);
    expect(second.task).toBe("Review item-1");
    expect(second.task).not.toContain(first.id);
    expect(second.parentTaskId).toBeUndefined();
  });
});
