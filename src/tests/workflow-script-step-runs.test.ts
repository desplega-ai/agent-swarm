import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  closeDb,
  createAgent,
  createWorkflow,
  getDbClient,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
  listScriptRuns,
  recordInlineScriptRun,
} from "../be/db";
import { upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import type { WorkflowDefinition } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { InProcessEventBus } from "../workflows/event-bus";
import { ForeachExecutor } from "../workflows/executors/foreach";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { SwarmScriptExecutor } from "../workflows/executors/swarm-script";
import { setScriptStepRunWriterForTests } from "../workflows/script-step-runs";
import { interpolate } from "../workflows/template";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";

// The history row of a workflow swarm-script step is written from the settled,
// persisted step, outside the node deadline. A slow or failing history insert
// must not change the step outcome, and every row must point at a real step.

const skip = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS);
const TEST_DB_PATH = "./test-workflow-script-step-runs.sqlite";
const noOpEmbeddingProvider = {
  name: "test/noop-script-step-runs-embedding",
  dimensions: 1,
  async embed() {
    return null;
  },
  async embedBatch(texts: string[]) {
    return texts.map(() => null);
  },
};

let savedEnv: NodeJS.ProcessEnv;
let agentId: string;
let registry: ExecutorRegistry;

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(TEST_DB_PATH + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function saveScript(name: string, source: string) {
  return upsertScriptByName({
    name,
    scope: "agent",
    scopeId: agentId,
    source,
    description: `${name} test script`,
    intent: "workflow-script-step-runs test fixture",
    signatureJson: JSON.stringify({ args: { type: "object" }, result: { type: "object" } }),
    agentId,
    typeChecked: true,
  });
}

async function runWorkflow(def: WorkflowDefinition) {
  const wf = await createWorkflow({
    name: `script-step-runs-${crypto.randomUUID()}`,
    definition: def,
    createdByAgentId: agentId,
  });
  const runId = await startWorkflowExecution(wf, {}, registry);
  const steps = await getWorkflowRunStepsByRunId(runId);
  const rows = (await listScriptRuns({ source: "workflow" })).filter(
    (row) => row.workflowRunId === runId,
  );
  return { run: await getWorkflowRun(runId), steps, rows };
}

const OK_SOURCE = `export default async () => ({ ok: true });`;

beforeAll(async () => {
  savedEnv = { ...process.env };
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  process.env.AGENT_SWARM_API_KEY = "example-test-script-step-runs-key-1234567890";
  delete process.env.API_KEY;
  setScriptEmbeddingProviderForTests(noOpEmbeddingProvider);
  agentId = (await createAgent({ name: "script-step-runs-agent", isLead: true, status: "idle" }))
    .id;
  const db = await import("../be/db");
  const deps = {
    db,
    eventBus: new InProcessEventBus(),
    interpolate: (template: string, ctx: Record<string, unknown>) =>
      interpolate(template, ctx).result,
  };
  registry = new ExecutorRegistry();
  registry.register(new SwarmScriptExecutor(deps));
  registry.register(new ForeachExecutor(deps));
});

afterAll(async () => {
  setScriptEmbeddingProviderForTests(null);
  closeDb();
  await removeDbFiles();
  process.env = savedEnv;
});

beforeEach(async () => {
  const client = getDbClient();
  await client.run("DELETE FROM script_runs");
  await client.run("DELETE FROM workflow_run_steps");
  await client.run("DELETE FROM workflow_runs");
  await client.run("DELETE FROM scripts");
  await client.run("DELETE FROM workflows");
});

afterEach(() => setScriptStepRunWriterForTests(null));

describe("workflow swarm-script history rows", () => {
  skip("a history write slower than the node deadline leaves the step completed", async () => {
    await saveScript("step-runs-ok", OK_SOURCE);
    // Longer than the node's whole budget: inside the deadline it would time
    // the step out.
    setScriptStepRunWriterForTests(async (data) => {
      await Bun.sleep(2_500);
      return recordInlineScriptRun(data);
    });
    const { run, steps, rows } = await runWorkflow({
      nodes: [
        {
          id: "s",
          type: "swarm-script",
          config: { scriptName: "step-runs-ok", timeoutMs: 2_000 },
        },
      ],
    });
    expect(steps.map((s) => s.status)).toEqual(["completed"]);
    expect(run?.status).toBe("completed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "completed", sourceStepId: steps[0]?.id });
  });

  skip("a rejected history write leaves the step completed and writes no row", async () => {
    await saveScript("step-runs-ok", OK_SOURCE);
    setScriptStepRunWriterForTests(async () => {
      throw new Error("history insert refused");
    });
    const { run, steps, rows } = await runWorkflow({
      nodes: [
        { id: "s", type: "swarm-script", config: { scriptName: "step-runs-ok" }, next: "t" },
        { id: "t", type: "swarm-script", config: { scriptName: "step-runs-ok" } },
      ],
    });
    // The walk goes on to the successor, and the run completes.
    expect(steps.map((s) => [s.nodeId, s.status])).toEqual([
      ["s", "completed"],
      ["t", "completed"],
    ]);
    expect(run?.status).toBe("completed");
    expect(rows).toEqual([]);
  });

  test("a stale pin records a failed row for the step", async () => {
    await saveScript("step-runs-ok", OK_SOURCE);
    const { steps, rows } = await runWorkflow({
      nodes: [
        {
          id: "s",
          type: "swarm-script",
          config: { scriptName: "step-runs-ok", pinHash: "0".repeat(64) },
        },
      ],
    });
    expect(steps.map((s) => s.status)).toEqual(["failed"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "failed",
      scriptName: "step-runs-ok",
      sourceStepId: steps[0]?.id,
    });
    expect(rows[0]?.error).toContain("pinHash");
  });

  skip("an output-schema failure records a failed row, not a completed one", async () => {
    await saveScript("step-runs-ok", OK_SOURCE);
    const { steps, rows } = await runWorkflow({
      nodes: [
        {
          id: "s",
          type: "swarm-script",
          config: { scriptName: "step-runs-ok" },
          outputSchema: { type: "object", required: ["missing"] },
        },
      ],
    });
    expect(steps.map((s) => s.status)).toEqual(["failed"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", sourceStepId: steps[0]?.id });
    expect(rows[0]?.error).toContain("utput");
  });

  skip("a swarm-script validator's row points at the step it validated", async () => {
    await saveScript("step-runs-ok", OK_SOURCE);
    await saveScript("step-runs-check", `export default async () => ({ pass: true });`);
    const { steps, rows } = await runWorkflow({
      nodes: [
        {
          id: "s",
          type: "swarm-script",
          config: { scriptName: "step-runs-ok" },
          validation: { executor: "swarm-script", config: { scriptName: "step-runs-check" } },
        },
      ],
    });
    expect(steps).toHaveLength(1);
    const stepIds = new Set(steps.map((s) => s.id));
    expect(rows.map((r) => r.scriptName).sort()).toEqual(["step-runs-check", "step-runs-ok"]);
    for (const row of rows) expect(stepIds.has(row.sourceStepId ?? "")).toBe(true);
  });

  skip("each foreach item attempt points at its own child step row", async () => {
    await saveScript("step-runs-ok", OK_SOURCE);
    const { steps, rows } = await runWorkflow({
      nodes: [
        {
          id: "each",
          type: "foreach",
          config: {
            over: [{ id: "a" }, { id: "b" }],
            itemKey: "id",
            body: { type: "swarm-script", config: { scriptName: "step-runs-ok" } },
          },
        },
      ],
    });
    const children = steps.filter((s) => s.nodeId.startsWith("each#"));
    expect(children).toHaveLength(2);
    expect(rows.map((r) => r.sourceStepId).sort()).toEqual(children.map((c) => c.id).sort());
    expect(rows.every((r) => r.status === "completed")).toBe(true);
  });
});
