import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import { closeDb, initDb } from "../be/db";
import type { ExecutorMeta, WorkflowDefinition } from "../types";
import {
  findEntryNodes,
  generateEdges,
  getSuccessors,
  validateDefinition,
} from "../workflows/definition";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorInput,
  type ExecutorResult,
} from "../workflows/executors/base";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { SwarmScriptExecutor } from "../workflows/executors/swarm-script";

const TEST_DB_PATH = "./test-workflow-registry.sqlite";

// ─── Test Executor Implementations ───────────────────────────

class TestInstantExecutor extends BaseExecutor<
  typeof TestInstantExecutor.schema,
  typeof TestInstantExecutor.outSchema
> {
  static readonly schema = z.object({ message: z.string() });
  static readonly outSchema = z.object({ result: z.string() });

  readonly type = "test-instant";
  readonly mode = "instant" as const;
  readonly configSchema = TestInstantExecutor.schema;
  readonly outputSchema = TestInstantExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof TestInstantExecutor.schema>,
    _context: Readonly<Record<string, unknown>>,
    _meta: ExecutorMeta,
  ): Promise<ExecutorResult<z.infer<typeof TestInstantExecutor.outSchema>>> {
    return {
      status: "success",
      output: { result: `processed: ${config.message}` },
    };
  }
}

class TestBranchExecutor extends BaseExecutor<
  typeof TestBranchExecutor.schema,
  typeof TestBranchExecutor.outSchema
> {
  static readonly schema = z.object({ value: z.number() });
  static readonly outSchema = z.object({ passed: z.boolean() });

  readonly type = "test-branch";
  readonly mode = "instant" as const;
  readonly configSchema = TestBranchExecutor.schema;
  readonly outputSchema = TestBranchExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof TestBranchExecutor.schema>,
    _context: Readonly<Record<string, unknown>>,
    _meta: ExecutorMeta,
  ): Promise<ExecutorResult<z.infer<typeof TestBranchExecutor.outSchema>>> {
    const passed = config.value > 0;
    return {
      status: "success",
      output: { passed },
      nextPort: passed ? "true" : "false",
    };
  }
}

// ─── Mock Dependencies ───────────────────────────────────────

const mockDeps: ExecutorDependencies = {
  db: {} as typeof import("../be/db"),
  eventBus: { emit: () => {}, on: () => {}, off: () => {} },
  interpolate: (t: string) => t,
};

const mockMeta: ExecutorMeta = {
  runId: "00000000-0000-0000-0000-000000000001",
  stepId: "00000000-0000-0000-0000-000000000002",
  nodeId: "test-node",
  workflowId: "00000000-0000-0000-0000-000000000003",
  dryRun: false,
};

// ─── Tests ───────────────────────────────────────────────────

describe("Workflow Registry & Definition (Phase 1)", () => {
  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    closeDb();
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  // ---------------------------------------------------------------------------
  // BaseExecutor
  // ---------------------------------------------------------------------------
  describe("BaseExecutor", () => {
    test("fails on invalid config", async () => {
      const executor = new TestInstantExecutor(mockDeps);
      const input: ExecutorInput = {
        config: { wrong_field: 123 },
        context: {},
        meta: mockMeta,
      };
      const result = await executor.run(input);
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Input validation failed");
    });
  });

  // ---------------------------------------------------------------------------
  // generateEdges()
  // ---------------------------------------------------------------------------
  describe("generateEdges()", () => {
    test("generates edges from port-based next refs", () => {
      const def: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {}, next: { true: "b", false: "c" } },
          { id: "b", type: "test", config: {} },
          { id: "c", type: "test", config: {} },
        ],
      };
      const edges = generateEdges(def);
      expect(edges).toHaveLength(2);
      const trueEdge = edges.find((e) => e.sourcePort === "true");
      const falseEdge = edges.find((e) => e.sourcePort === "false");
      expect(trueEdge?.target).toBe("b");
      expect(falseEdge?.target).toBe("c");
    });
  });

  // ---------------------------------------------------------------------------
  // findEntryNodes()
  // ---------------------------------------------------------------------------
  describe("findEntryNodes()", () => {
    test("finds the single entry node", () => {
      const def: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {}, next: "b" },
          { id: "b", type: "test", config: {} },
        ],
      };
      const entries = findEntryNodes(def);
      expect(entries).toHaveLength(1);
      expect(entries[0].id).toBe("a");
    });
  });

  // ---------------------------------------------------------------------------
  // getSuccessors()
  // ---------------------------------------------------------------------------
  describe("getSuccessors()", () => {
    test("returns successor for string next", () => {
      const def: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {}, next: "b" },
          { id: "b", type: "test", config: {} },
        ],
      };
      const successors = getSuccessors(def, "a", "default");
      expect(successors).toHaveLength(1);
      expect(successors[0].id).toBe("b");
    });

    test("returns correct successor for port-based next", () => {
      const def: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {}, next: { true: "b", false: "c" } },
          { id: "b", type: "test", config: {} },
          { id: "c", type: "test", config: {} },
        ],
      };
      const trueSuccessors = getSuccessors(def, "a", "true");
      expect(trueSuccessors).toHaveLength(1);
      expect(trueSuccessors[0].id).toBe("b");

      const falseSuccessors = getSuccessors(def, "a", "false");
      expect(falseSuccessors).toHaveLength(1);
      expect(falseSuccessors[0].id).toBe("c");
    });

    test("returns all targets when no port specified on record next", () => {
      const def: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {}, next: { x: "b", y: "c" } },
          { id: "b", type: "test", config: {} },
          { id: "c", type: "test", config: {} },
        ],
      };
      const all = getSuccessors(def, "a");
      expect(all).toHaveLength(2);
    });
  });

  // ---------------------------------------------------------------------------
  // validateDefinition()
  // ---------------------------------------------------------------------------
  describe("validateDefinition()", () => {
    test("detects missing next target", () => {
      const def: WorkflowDefinition = {
        nodes: [{ id: "a", type: "test", config: {}, next: "nonexistent" }],
      };
      const result = validateDefinition(def);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(expect.stringContaining("non-existent next target"));
    });

    test("detects missing port-based target", () => {
      const def: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {}, next: { true: "b", false: "missing" } },
          { id: "b", type: "test", config: {} },
        ],
      };
      const result = validateDefinition(def);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('"missing"'))).toBe(true);
    });

    test("detects multiple entry nodes", () => {
      const def: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {} },
          { id: "b", type: "test", config: {} },
        ],
      };
      const result = validateDefinition(def);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(expect.stringContaining("Multiple entry nodes"));
    });

    test("detects unregistered executor types when registry provided", () => {
      const def: WorkflowDefinition = {
        nodes: [{ id: "a", type: "unknown-type", config: {} }],
      };
      const registry = new ExecutorRegistry();
      registry.register(new TestInstantExecutor(mockDeps));

      const result = validateDefinition(def, registry);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.stringContaining('unregistered executor type "unknown-type"'),
      );
    });

    test("rejects executor config with node, field, value, and maximum", () => {
      const def: WorkflowDefinition = {
        nodes: [
          {
            id: "run-report",
            type: "swarm-script",
            config: { scriptName: "report", timeoutMs: 300_001 },
          },
        ],
      };
      const registry = new ExecutorRegistry();
      registry.register(new SwarmScriptExecutor(mockDeps));

      const result = validateDefinition(def, registry);
      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(
        expect.stringMatching(
          /Node "run-report" \(swarm-script\) config\.timeoutMs has invalid value 300001:.*300000/,
        ),
      );
    });

    test("defers interpolated config values to execution-time validation", () => {
      const def: WorkflowDefinition = {
        nodes: [
          {
            id: "dynamic-branch",
            type: "test-branch",
            config: { value: "{{input.value}}" },
          },
        ],
      };
      const registry = new ExecutorRegistry();
      registry.register(new TestBranchExecutor(mockDeps));

      expect(validateDefinition(def, registry)).toEqual({ valid: true, errors: [] });
    });

    test("cycle is allowed (directed graph, not DAG)", () => {
      // Both reference each other: a→b, b→a. Neither is unreferenced.
      // This means no entry node — which IS an error.
      const fullCycle: WorkflowDefinition = {
        nodes: [
          { id: "a", type: "test", config: {}, next: "b" },
          { id: "b", type: "test", config: {}, next: "a" },
        ],
      };
      const fullCycleResult = validateDefinition(fullCycle);
      expect(fullCycleResult.valid).toBe(false);
      expect(fullCycleResult.errors).toContainEqual(expect.stringContaining("No entry node"));

      // But a self-referencing cycle with an entry is fine:
      const defWithEntry: WorkflowDefinition = {
        nodes: [
          { id: "start", type: "test", config: {}, next: "loop" },
          { id: "loop", type: "test", config: {}, next: "loop" },
        ],
      };
      const result = validateDefinition(defWithEntry);
      expect(result.valid).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // DB integration (schemas round-trip)
  // ---------------------------------------------------------------------------
  describe("DB integration", () => {
    test("retry-related step queries work", async () => {
      const db = await import("../be/db");
      const workflow = await db.createWorkflow({
        name: "test-retry-queries",
        definition: {
          nodes: [{ id: "a", type: "test", config: {} }],
        },
      });

      const run = await db.createWorkflowRun({
        id: crypto.randomUUID(),
        workflowId: workflow.id,
      });

      const step = await db.createWorkflowRunStep({
        id: crypto.randomUUID(),
        runId: run.id,
        nodeId: "a",
        nodeType: "test",
      });

      // Update with retry fields
      await db.updateWorkflowRunStep(step.id, {
        status: "completed",
        idempotencyKey: `${run.id}:a`,
        finishedAt: new Date().toISOString(),
      });

      // Test getCompletedStepNodeIds
      const completed = await db.getCompletedStepNodeIds(run.id);
      expect(completed).toContain("a");

      // Test getStepByIdempotencyKey
      const found = await db.getStepByIdempotencyKey(`${run.id}:a`);
      expect(found).not.toBeNull();
      expect(found!.nodeId).toBe("a");

      // Test getLastSuccessfulRun
      await db.updateWorkflowRun(run.id, {
        status: "completed",
        finishedAt: new Date().toISOString(),
      });
      const lastSuccess = await db.getLastSuccessfulRun(workflow.id);
      expect(lastSuccess).not.toBeNull();
      expect(lastSuccess!.id).toBe(run.id);

      // Clean up
      await db.deleteWorkflow(workflow.id);
    });
  });
});
