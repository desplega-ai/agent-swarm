import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EXTENSION_ACTIVE_RUNS, extensionActorId } from "@desplega/extensions/runtime-operations";
import {
  closeDb,
  createAgent,
  createWorkflow,
  getDbClient,
  getTaskByWorkflowRunStepId,
  getWorkflowRun,
  getWorkflowRunStepsByRunId,
  initDb,
  listWorkflows,
} from "../be/db";
import * as workflowRunsModule from "../be/db/workflow-runs";
import { getWorkflowRunPrincipalRow } from "../be/db/workflow-runs";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import {
  enableExtension,
  installExtensionWithAssets,
  stopExtensionRuntime,
} from "../extensions/lifecycle";
import * as principalModule from "../extensions/principal";
import { invokeToolInProcess } from "../http/mcp-bridge";
import type { ExtensionPrincipal } from "../rbac/types";
import type { Extension, Workflow } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import {
  extensionRunDefinitionRefusal,
  extensionStartRefusal,
} from "../workflows/extension-run-nodes";
import { getExecutorRegistry } from "../workflows/index";
import { retryFailedRun } from "../workflows/resume";
import { decideWorkflowRunPrincipal } from "../workflows/run-principal";
import { markLegacyInstallation } from "./fixtures/extensions/load";

const TEST_DB_PATH = "./test-extension-workflow-trigger.sqlite";

const ROUTE = `definition:
  nodes:
    - id: route
      type: property-match
      config:
        conditions: [{ field: "trigger.kind", op: "neq", value: "never" }]
`;

/** A package of a routing workflow, a failing one, an agent-task one and one that waits a day. */
function packageBundle(name: string) {
  return {
    manifest: {
      name,
      description: name,
      version: "1.0.0",
      runtime: "api",
      assets: {
        workflows: [
          { file: "workflows/route.yaml" },
          { file: "workflows/fail.yaml" },
          { file: "workflows/ask.yaml" },
          { file: "workflows/hold.yaml" },
        ],
      },
    },
    files: {
      "workflows/route.yaml": `name: ${name}-route\ndescription: Route\n${ROUTE}`,
      "workflows/fail.yaml": `name: ${name}-fail
description: Fails
definition:
  nodes:
    - id: pick
      type: code-match
      config:
        code: "(input) => 'nowhere'"
        outputPorts: ["somewhere"]
`,
      "workflows/ask.yaml": `name: ${name}-ask
description: Ask an agent
definition:
  nodes:
    - id: ask
      type: agent-task
      config:
        template: "Handle {{trigger.text}}"
`,
      "workflows/hold.yaml": `name: ${name}-hold
description: Waits a day
definition:
  nodes:
    - id: hold
      type: wait
      config:
        mode: time
        durationMs: 86400000
`,
    },
  };
}

async function installPackage(name: string, opts: { legacy?: boolean } = {}): Promise<Extension> {
  const { extension } = await installExtensionWithAssets({
    ...packageBundle(name),
    activate: false,
  });
  if (opts.legacy) await markLegacyInstallation(extension.id);
  return await enableExtension(extension.id);
}

async function workflow(name: string): Promise<Workflow> {
  const found = (await listWorkflows()).find((w) => w.name === name);
  if (!found) throw new Error(`no workflow ${name}`);
  return found;
}

const GRANTS = ["trigger-workflow", "retry-workflow-run", "send-task"];

function principalOf(extension: Extension, version = extension.activeVersion): ExtensionPrincipal {
  return {
    kind: "extension",
    extensionId: extension.id,
    version,
    name: extension.name,
    operations: GRANTS,
  };
}

type Answer = { success?: boolean; message?: string; code?: string; runId?: string };

/** A bridge call of the extension, as its hook makes it. `fromRun` makes it from a script run. */
async function asExtension(
  extension: ExtensionPrincipal,
  toolName: string,
  args: Record<string, unknown>,
  fromRun = false,
): Promise<Answer> {
  const result = (await invokeToolInProcess({
    toolName,
    args,
    callOrigin: "extension",
    extension,
    extensionProvenance: fromRun ? { sourceStepId: crypto.randomUUID() } : undefined,
  })) as { structuredContent?: Record<string, unknown> };
  return (result.structuredContent ?? {}) as Answer;
}

async function runIds(workflowId: string): Promise<string[]> {
  const rows = await getDbClient().query<{ id: string }>(
    "SELECT id FROM workflow_runs WHERE workflowId = ?",
    [workflowId],
  );
  return rows.map((row) => row.id);
}

async function waitForStatus(runId: string, status: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while ((await getWorkflowRun(runId))?.status !== status && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  expect((await getWorkflowRun(runId))?.status).toBe(status);
}

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    await Bun.file(TEST_DB_PATH + suffix)
      .delete()
      .catch(() => {});
  }
}

describe("the node rule of a run that an extension starts", () => {
  test("allows only scripts, routing, foreach and time waits, also in bodies and validators", () => {
    const node = (type: string, config: Record<string, unknown> = {}, extra = {}) => ({
      id: type,
      type,
      config,
      ...extra,
    });
    expect(
      extensionRunDefinitionRefusal({
        nodes: [
          node("swarm-script"),
          node("property-match"),
          node("code-match"),
          node("wait", { mode: "time" }),
          node("foreach", { body: { type: "swarm-script", config: {} } }),
        ],
      }),
    ).toBeNull();
    for (const [nodes, refused] of [
      [[node("agent-task")], '"agent-task"'],
      [[node("wait", { mode: "event" })], '"wait"'],
      [[node("foreach", { body: { type: "agent-task", config: {} } })], '"agent-task"'],
      [[node("swarm-script", {}, { validation: { config: {} } })], '"validate"'],
      [
        [node("swarm-script", {}, { validation: { executor: "raw-llm", config: {} } })],
        '"raw-llm"',
      ],
      [[node("sub-workflow"), node("notify")], '"notify", "sub-workflow"'],
    ] as const) {
      expect(extensionRunDefinitionRefusal({ nodes })).toContain(`cannot run ${refused} nodes`);
    }
  });

  test("refuses secret or env input before the run starts", () => {
    const definition = { nodes: [{ id: "a", type: "property-match", config: {} }] };
    expect(extensionStartRefusal({ definition, input: { plain: "x" } })).toBeNull();
    expect(extensionStartRefusal({ definition, input: { token: "secret.TOKEN" } })).toContain(
      "cannot hold config.read.secrets",
    );
    expect(
      extensionStartRefusal({ definition, input: { home: "{{p}}" }, params: { p: `\${HOME}` } }),
    ).toContain('"home"');
  });
});

describe("trigger-workflow and retry-workflow-run for a principal-mode extension", () => {
  // The black-box cases (grant, scope, node refusals, retries, the loop, the limits) are in
  // scripts/e2e/scenarios/extension-workflow-trigger.ts. These need in-process control: a race
  // between the check and the pin, a run row that only a direct write makes, concurrent calls.
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests({
      name: "test/noop-workflow-trigger",
      dimensions: 1,
      async embed() {
        return null;
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => null);
      },
    });
  });

  afterAll(async () => {
    await stopExtensionRuntime();
    setScriptEmbeddingProviderForTests(null);
    closeDb();
    await removeDbFiles();
  });

  beforeEach(async () => {
    await stopExtensionRuntime();
    const client = getDbClient();
    await client.run("DELETE FROM extensions");
    await client.run("DELETE FROM agent_tasks");
    await client.run("DELETE FROM workflow_run_steps");
    await client.run("DELETE FROM workflow_runs");
    await client.run("DELETE FROM workflows");
  });

  test("a workflow that leaves the package before the pin gets no run", async () => {
    const ops = await installPackage("ops");
    const route = await workflow("ops-route");
    // The scope check sees the package. Every later read sees the workflow outside it.
    const real = principalModule.principalAssetOwner;
    let reads = 0;
    const owner = spyOn(principalModule, "principalAssetOwner").mockImplementation(
      async (kind, id) => (reads++ === 0 ? real(kind, id) : null),
    );
    try {
      const refused = await asExtension(principalOf(ops), "trigger-workflow", { id: route.id });
      expect(refused).toMatchObject({ success: false, code: "forbidden" });
      expect(refused.message).toContain("no longer belongs to the active version");
      expect(await runIds(route.id)).toEqual([]);
    } finally {
      owner.mockRestore();
    }
  });

  test("a version that is no longer active gets no run", async () => {
    const ops = await installPackage("ops");
    const route = await workflow("ops-route");
    // The hook of version 2 calls while version 1 is active (an activation in between).
    const refused = await asExtension(principalOf(ops, 2), "trigger-workflow", { id: route.id });
    expect(refused).toMatchObject({ success: false, code: "forbidden" });
    expect(refused.message).toContain("no longer belongs to the active version");
    expect(await runIds(route.id)).toEqual([]);
  });

  test("scopes its idempotency key to the extension", async () => {
    const ops = await installPackage("ops");
    const route = await workflow("ops-route");
    const first = await asExtension(principalOf(ops), "trigger-workflow", {
      id: route.id,
      idempotencyKey: "hook-1",
    });
    const again = await asExtension(principalOf(ops), "trigger-workflow", {
      id: route.id,
      idempotencyKey: "hook-1",
    });
    expect(first.success).toBe(true);
    expect(again).toMatchObject({ success: true, runId: first.runId });
    const claims = await getDbClient().query<{ principal: string }>(
      "SELECT principal FROM workflow_idempotency_keys WHERE workflowId = ?",
      [route.id],
    );
    expect(claims.map((row) => row.principal)).toEqual([`extension:${ops.id}`]);
  });

  test("retries from a hook only, on a run of its version, with the run's own definition", async () => {
    const ops = await installPackage("ops");
    const me = principalOf(ops);
    const fail = await workflow("ops-fail");
    const own = (await asExtension(me, "trigger-workflow", { id: fail.id })).runId!;
    await waitForStatus(own, "failed");
    const fromRun = await asExtension(me, "retry-workflow-run", { runId: own }, true);
    expect(fromRun).toMatchObject({ success: false, code: "forbidden" });
    expect(fromRun.message).toContain("only from a hook");

    // Direct writes: a run that names version 2 as its starter but acts as version 1, and a run
    // of its own whose definition holds a node outside the rule. Neither is retried.
    const mixed = await startWorkflowExecution(fail, {}, getExecutorRegistry(), {
      triggeredByAgentId: extensionActorId(principalOf(ops, 2)),
    });
    await waitForStatus(mixed, "failed");
    const otherVersion = await asExtension(principalOf(ops, 2), "retry-workflow-run", {
      runId: mixed,
    });
    expect(otherVersion).toMatchObject({ success: false, code: "forbidden" });
    const ask = await workflow("ops-ask");
    const old = await startWorkflowExecution(ask, {}, getExecutorRegistry(), {
      triggeredByAgentId: extensionActorId(me),
    });
    await waitForStatus(old, "failed");
    const stepsBefore = JSON.stringify(await getWorkflowRunStepsByRunId(old));
    const blocked = await asExtension(me, "retry-workflow-run", { runId: old });
    expect(blocked).toMatchObject({ success: false, code: "forbidden" });
    expect(blocked.message).toContain('cannot run "agent-task" nodes');
    expect(JSON.stringify(await getWorkflowRunStepsByRunId(old))).toBe(stepsBefore);
  });

  test("keeps at most EXTENSION_ACTIVE_RUNS runs in progress, also for concurrent calls", async () => {
    const ops = await installPackage("ops");
    const me = principalOf(ops);
    const hold = await workflow("ops-hold");
    const answers = await Promise.all(
      Array.from({ length: EXTENSION_ACTIVE_RUNS + 3 }, () =>
        asExtension(me, "trigger-workflow", { id: hold.id }),
      ),
    );
    expect(answers.filter((a) => a.success === true)).toHaveLength(EXTENSION_ACTIVE_RUNS);
    const refused = answers.filter((a) => a.success !== true);
    expect(refused).toHaveLength(3);
    for (const answer of refused) expect(answer.code).toBe("too_many_runs");
    expect(await runIds(hold.id)).toHaveLength(EXTENSION_ACTIVE_RUNS);
  });

  test("an admission ends when the run row commits, not when its walk ends", async () => {
    const ops = await installPackage("ops");
    const me = principalOf(ops);
    const route = (await workflow("ops-route")).id;
    const failed = (
      await asExtension(me, "trigger-workflow", { id: (await workflow("ops-fail")).id })
    ).runId!;
    await waitForStatus(failed, "failed");
    // From here every routing node waits for the gate: a walk that reaches one blocks.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const slow = ["property-match", "code-match"].map((type) => {
      const executor = getExecutorRegistry().get(type) as unknown as {
        execute: (...args: unknown[]) => Promise<unknown>;
      };
      const real = executor.execute.bind(executor);
      return spyOn(executor, "execute").mockImplementation(async (...args: unknown[]) => {
        await gate;
        return real(...args);
      });
    });
    const within = <T>(call: Promise<T>) =>
      Promise.race([call, Bun.sleep(1_000).then(() => "still waiting" as const)]);
    try {
      // Both calls walk their run at the gate. The next start of the extension does not wait.
      const walking = [
        asExtension(me, "trigger-workflow", { id: route, wait: true }),
        asExtension(me, "retry-workflow-run", { runId: failed }),
      ];
      await Bun.sleep(100);
      expect(await within(asExtension(me, "trigger-workflow", { id: route }))).toMatchObject({
        success: true,
      });
      open();
      await Promise.all(walking);
    } finally {
      open();
      for (const spy of slow) spy.mockRestore();
    }
  });

  test("a count that returns late admits no run past the limit", async () => {
    const ops = await installPackage("ops");
    const me = principalOf(ops);
    const hold = await workflow("ops-hold");
    for (let i = 0; i < EXTENSION_ACTIVE_RUNS - 1; i++) {
      expect((await asExtension(me, "trigger-workflow", { id: hold.id })).success).toBe(true);
    }
    // The first count reads one place left, then returns only after a second trigger had the time
    // to count, commit and release.
    const real = workflowRunsModule.countActiveExtensionStartedRuns;
    let resume!: () => void;
    const late = new Promise<void>((resolve) => (resume = resolve));
    let counts = 0;
    const count = spyOn(workflowRunsModule, "countActiveExtensionStartedRuns").mockImplementation(
      async (id) => {
        const active = await real(id);
        if (counts++ === 0) await late;
        return active;
      },
    );
    try {
      const first = asExtension(me, "trigger-workflow", { id: hold.id });
      await Bun.sleep(50);
      const second = asExtension(me, "trigger-workflow", { id: hold.id });
      await Bun.sleep(300);
      resume();
      const answers = await Promise.all([first, second]);
      expect(answers.filter((a) => a.success === true)).toHaveLength(1);
      expect(answers.filter((a) => a.code === "too_many_runs")).toHaveLength(1);
      expect(await runIds(hold.id)).toHaveLength(EXTENSION_ACTIVE_RUNS);
    } finally {
      count.mockRestore();
    }
  });
});

describe("the executor wall and the run principal", () => {
  beforeAll(async () => {
    await removeDbFiles();
    initDb(TEST_DB_PATH);
  });

  afterAll(async () => {
    await stopExtensionRuntime();
    closeDb();
    await removeDbFiles();
  });

  test("an extension-started run refuses an agent-task node, also on a retry and in a foreach body", async () => {
    // trigger-workflow refuses such a definition before a run starts: this wall guards the
    // executor calls that no tool checks (a definition that changed, a retry, a foreach item).
    const registry = getExecutorRegistry();
    const retry = { maxRetries: 2, strategy: "static", baseDelayMs: 0, maxDelayMs: 0 };
    for (const [name, nodes] of [
      ["direct", [{ id: "ask", type: "agent-task", config: { template: "X" }, retry }]],
      [
        "body",
        [
          {
            id: "each",
            type: "foreach",
            config: {
              over: "{{trigger.items}}",
              itemKey: "id",
              body: { type: "agent-task", config: { template: "Y" } },
            },
          },
        ],
      ],
    ] as const) {
      const wf = await createWorkflow({
        name: `extension-started-${name}`,
        definition: { nodes: nodes as unknown as Workflow["definition"]["nodes"] },
      });
      const runId = await startWorkflowExecution(wf, { items: [{ id: "a" }] }, registry, {
        triggeredByAgentId: "extension:ext-1@1",
      });
      await waitForStatus(runId, "failed");
      const steps = await getWorkflowRunStepsByRunId(runId);
      expect(JSON.stringify(steps.map((s) => s.error))).toContain('cannot run \\"agent-task\\"');
      for (const step of steps) {
        expect(await getTaskByWorkflowRunStepId(step.id)).toBeNull();
        // A refusal is final: the node's retry policy does not repeat it.
        expect([step.retryCount, step.nextRetryAt ?? null]).toEqual([0, null]);
      }
      if (name === "direct") {
        await retryFailedRun(runId, registry);
        await waitForStatus(runId, "failed");
        for (const step of await getWorkflowRunStepsByRunId(runId)) {
          expect(await getTaskByWorkflowRunStepId(step.id)).toBeNull();
        }
      }
    }
  });

  test("a starter that claims an extension but does not parse is refused too", async () => {
    const wf = await createWorkflow({
      name: "unparsed-starter",
      definition: { nodes: [{ id: "ask", type: "agent-task", config: { template: "U" } }] },
    });
    const runId = await startWorkflowExecution(wf, {}, getExecutorRegistry(), {
      triggeredByAgentId: "extension:no-version",
    });
    await waitForStatus(runId, "failed");
    const [step] = await getWorkflowRunStepsByRunId(runId);
    expect(step?.error).toContain('cannot run "agent-task" nodes');
    expect(await getTaskByWorkflowRunStepId(step!.id)).toBeNull();
  });

  test("a run that an agent or a person starts runs the same node, as on main", async () => {
    const agent = await createAgent({ name: "starter", isLead: false, status: "idle" });
    const wf = await createWorkflow({
      name: "agent-started",
      definition: { nodes: [{ id: "ask", type: "agent-task", config: { template: "Z" } }] },
    });
    for (const triggeredByAgentId of [agent.id, undefined]) {
      const runId = await startWorkflowExecution(wf, {}, getExecutorRegistry(), {
        triggeredByAgentId,
      });
      const [step] = await getWorkflowRunStepsByRunId(runId);
      expect(step?.status).toBe("waiting");
      expect(await getTaskByWorkflowRunStepId(step!.id)).not.toBeNull();
      expect((await getWorkflowRunPrincipalRow(runId))?.triggeredByAgentId ?? undefined).toBe(
        triggeredByAgentId,
      );
    }
  });

  test("a workflow outside the starter's package or version gets no principal", async () => {
    const wf = await createWorkflow({
      name: "not-a-package-workflow",
      definition: { nodes: [{ id: "r", type: "property-match", config: { conditions: [] } }] },
    });
    expect(
      await decideWorkflowRunPrincipal(wf, "extension:ext-1@1", {
        extensionId: "ext-1",
        version: 1,
      }),
    ).toEqual({
      ok: false,
      error:
        "the workflow no longer belongs to the active version of the extension that started it",
    });
    expect(await decideWorkflowRunPrincipal(wf, undefined)).toEqual({ ok: true });
  });

  test("a legacy-mode installation's agent triggers as an agent, as on main", async () => {
    const { extension } = await installExtensionWithAssets({
      ...packageBundle("old"),
      activate: false,
    });
    await markLegacyInstallation(extension.id);
    await enableExtension(extension.id);
    const agent = await createAgent({ name: "ext:old", isLead: false, status: "idle" });
    const ask = await workflow("old-ask");
    const result = (await invokeToolInProcess({
      toolName: "trigger-workflow",
      args: { id: ask.id },
      agentId: agent.id,
      callOrigin: "extension",
    })) as { structuredContent?: Answer };
    const runId = result.structuredContent?.runId;
    expect(result.structuredContent?.success).toBe(true);
    const [step] = await getWorkflowRunStepsByRunId(runId!);
    expect(await getTaskByWorkflowRunStepId(step!.id)).not.toBeNull();
    expect((await getWorkflowRunPrincipalRow(runId!))?.triggeredByAgentId).toBe(agent.id);
  });
});
