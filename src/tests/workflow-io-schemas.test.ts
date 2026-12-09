import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import {
  closeDb,
  createWorkflow,
  deleteWorkflow,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
} from "../be/db";
import type { Workflow, WorkflowDefinition } from "../types";
import { startWorkflowExecution, walkGraph } from "../workflows/engine";
import {
  BaseExecutor,
  type ExecutorDependencies,
  type ExecutorResult,
} from "../workflows/executors/base";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { validateJsonSchema } from "../workflows/json-schema-validator";

const TEST_DB_PATH = "./test-workflow-io-schemas.sqlite";

// ─── Test Executors ──────────────────────────────────────────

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

/** Executor that returns arbitrary output for testing outputSchema validation */
class PassthroughExecutor extends BaseExecutor<
  typeof PassthroughExecutor.schema,
  typeof PassthroughExecutor.outSchema
> {
  static readonly schema = z.object({ data: z.unknown() });
  static readonly outSchema = z.record(z.string(), z.unknown());

  readonly type = "passthrough";
  readonly mode = "instant" as const;
  readonly configSchema = PassthroughExecutor.schema;
  readonly outputSchema = PassthroughExecutor.outSchema;

  protected async execute(
    config: z.infer<typeof PassthroughExecutor.schema>,
  ): Promise<ExecutorResult<z.infer<typeof PassthroughExecutor.outSchema>>> {
    return {
      status: "success",
      output: (config.data ?? {}) as Record<string, unknown>,
    };
  }
}

/** Executor that returns badly-typed output (for recovery validation test) */
class CorruptOutputExecutor extends BaseExecutor<
  typeof CorruptOutputExecutor.schema,
  typeof CorruptOutputExecutor.outSchema
> {
  static readonly schema = z.object({});
  static readonly outSchema = z.object({ value: z.number() });

  readonly type = "corrupt-test";
  readonly mode = "instant" as const;
  readonly configSchema = CorruptOutputExecutor.schema;
  readonly outputSchema = CorruptOutputExecutor.outSchema;

  protected async execute(): Promise<
    ExecutorResult<z.infer<typeof CorruptOutputExecutor.outSchema>>
  > {
    return { status: "success", output: { value: 42 } };
  }
}

// ─── Mock Dependencies ───────────────────────────────────────

const mockDeps: ExecutorDependencies = {
  db: {} as typeof import("../be/db"),
  eventBus: { emit: () => {}, on: () => {}, off: () => {} },
  interpolate: (t: string) => t,
};

function createTestRegistry(): ExecutorRegistry {
  const registry = new ExecutorRegistry();
  registry.register(new EchoExecutor(mockDeps));
  registry.register(new PassthroughExecutor(mockDeps));
  registry.register(new CorruptOutputExecutor(mockDeps));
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
    name: overrides?.name || `test-io-schemas-${workflowCounter}-${Date.now()}`,
    definition: def,
    triggers: overrides?.triggers,
    cooldown: overrides?.cooldown,
    input: overrides?.input,
  });
  createdWorkflowIds.push(workflow.id);
  return { ...workflow, ...overrides };
}

// ─── Tests ───────────────────────────────────────────────────

describe("Workflow I/O Schemas (Phase 3)", () => {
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

  // ─── JSON Schema Validator Unit Tests ────────────────────────

  describe("validateJsonSchema — unit tests", () => {
    test("type: string — invalid", () => {
      const errors = validateJsonSchema({ type: "string" }, 123);
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain("string");
    });

    test("type: array — invalid (object is not array)", () => {
      const errors = validateJsonSchema({ type: "array" }, { a: 1 });
      expect(errors.length).toBe(1);
    });

    test("type: object — invalid (null is not object)", () => {
      const errors = validateJsonSchema({ type: "object" }, null);
      expect(errors.length).toBe(1);
    });

    test("type: object — invalid (array is not object)", () => {
      const errors = validateJsonSchema({ type: "object" }, [1, 2]);
      expect(errors.length).toBe(1);
    });

    test("required fields — missing one", () => {
      const schema = { type: "object", required: ["a", "b"] };
      const errors = validateJsonSchema(schema, { a: 1 });
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain('"b"');
    });

    test("nested properties — valid", () => {
      const schema = {
        type: "object",
        properties: {
          name: { type: "string" },
          age: { type: "number" },
        },
        required: ["name"],
      };
      expect(validateJsonSchema(schema, { name: "Alice", age: 30 })).toEqual([]);
    });

    test("nested properties — wrong type", () => {
      const schema = {
        type: "object",
        properties: {
          name: { type: "string" },
          age: { type: "number" },
        },
      };
      const errors = validateJsonSchema(schema, { name: "Alice", age: "thirty" });
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain("age");
    });

    test("deeply nested properties", () => {
      const schema = {
        type: "object",
        properties: {
          user: {
            type: "object",
            properties: {
              profile: {
                type: "object",
                properties: {
                  email: { type: "string" },
                },
                required: ["email"],
              },
            },
          },
        },
      };
      // Valid
      expect(validateJsonSchema(schema, { user: { profile: { email: "a@b.com" } } })).toEqual([]);
      // Missing required nested field
      const errors = validateJsonSchema(schema, { user: { profile: {} } });
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain("email");
    });

    test("unknown type — passes (no blocking)", () => {
      expect(validateJsonSchema({ type: "foobar" }, 123)).toEqual([]);
    });
  });

  // ─── OutputSchema Validation ─────────────────────────────────

  describe("OutputSchema validation", () => {
    test("valid output passes schema check", async () => {
      const registry = createTestRegistry();
      const def: WorkflowDefinition = {
        nodes: [
          {
            id: "step1",
            type: "passthrough",
            config: { data: { result: "ok", count: 5 } },
            outputSchema: {
              type: "object",
              properties: {
                result: { type: "string" },
                count: { type: "number" },
              },
              required: ["result"],
            },
          },
        ],
      };

      const workflow = await makeWorkflow(def);
      const runId = await startWorkflowExecution(workflow, {}, registry);
      const run = await getWorkflowRun(runId);
      expect(run!.status).toBe("completed");
    });
  });

  // ─── Bug 5: Recovery Validation ──────────────────────────────

  describe("Bug 5 — Recovery output validation", () => {
    test("corrupted stored output is warned and skipped during recovery", async () => {
      const registry = createTestRegistry();
      const def: WorkflowDefinition = {
        nodes: [
          {
            id: "step1",
            type: "corrupt-test",
            config: {},
            next: "step2",
          },
          {
            id: "step2",
            type: "echo",
            config: { message: "done" },
          },
        ],
      };

      // First run completes normally
      const workflow = await makeWorkflow(def);
      const runId = await startWorkflowExecution(workflow, {}, registry);
      const run = await getWorkflowRun(runId);
      expect(run!.status).toBe("completed");

      // Now manually corrupt the stored output by updating the DB
      const steps = await getWorkflowRunStepsByRunId(runId);
      const step1 = steps.find((s) => s.nodeId === "step1");
      expect(step1).toBeDefined();

      // Import updateWorkflowRunStep to corrupt the output
      const { updateWorkflowRunStep } = await import("../be/db");
      await updateWorkflowRunStep(step1!.id, {
        output: "not-a-valid-object" as unknown,
      });

      // Re-walk the graph (simulates recovery). The corrupted output should
      // be skipped with a warning, but the walk should not crash.
      const ctx: Record<string, unknown> = { trigger: {} };
      const entryNodes = def.nodes.filter((n) => n.id === "step1");

      // Capture console.warn
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.join(" "));
      };

      await walkGraph(def, runId, ctx, entryNodes, registry, workflow.id);

      console.warn = origWarn;

      // Should have warned about corrupted output
      expect(warnings.some((w) => w.includes("Recovery") && w.includes("step1"))).toBe(true);
      // The corrupted output should NOT be in ctx
      expect(ctx.step1).toBeUndefined();
    });
  });
});
