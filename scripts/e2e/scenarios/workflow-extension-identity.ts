import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerLead, retireAgent } from "./core-helpers";
import {
  expectRunStatus,
  getRunDetail,
  outputOf,
  registerWorker,
  triggerWorkflow,
  waitForStep,
} from "./workflow-helpers";

export const workflowExtensionIdentity: Scenario = {
  name: "workflow-extension-identity",
  order: 360,
  async run(ctx) {
    const leadId = await registerLead(ctx, "wf-extension");
    const workerId = await registerWorker(ctx, "wf-extension");
    const name = `e2e-wf-extension-${ctx.nonce}`;
    const eventName = `${name}.continue`;
    const ids = new Set<string>();
    const runs = new Set<string>();
    let flagId: string | undefined;
    const source = `import type { ScriptContext } from "swarm-sdk";
export default async function run(_args: unknown, ctx: ScriptContext) {
  return { tasks: await ctx.swarm.task_list({ limit: 1 }), state: await ctx.swarm.kv_incr({ key: "runs" }) };
}`;
    const nodes = [
      {
        id: "hold",
        type: "wait",
        config: { mode: "event", eventName, scope: "run" },
        next: { event: "branch" },
      },
      {
        id: "branch",
        type: "code-match",
        config: {
          code: "() => typeof process === 'undefined' && typeof fetch === 'undefined' && typeof Bun === 'undefined' && typeof require === 'undefined'",
          outputPorts: ["true", "false"],
        },
        next: { true: "fan" },
      },
      {
        id: "fan",
        type: "foreach",
        config: {
          over: [{ id: "a" }, { id: "b" }],
          itemKey: "id",
          concurrency: 1,
          body: {
            type: "agent-task",
            config: { agentId: workerId, template: `${name} item {{item.id}}` },
          },
        },
        next: "validate",
      },
      {
        id: "validate",
        type: "validate",
        config: {
          targetNodeId: "fan",
          schema: { type: "object", properties: { okCount: { const: 2 } } },
        },
        inputs: { fan: "fan" },
        next: { pass: "probe" },
      },
      {
        id: "probe",
        type: "swarm-script",
        config: { scriptName: `${name}-probe`, scope: "global" },
      },
    ];
    const manifest = {
      name,
      description: "Workflow identity regression fixture",
      version: "1.0.0",
      runtime: "api",
      assets: {
        scripts: [
          { name: `${name}-probe`, description: "Check runtime permissions", file: "probe.ts" },
        ],
        workflows: [{ file: "workflow.json" }],
      },
    };
    const files = {
      "probe.ts": source,
      "workflow.json": JSON.stringify({ name: `${name}-main`, definition: { nodes } }),
    };
    const install = async (body: unknown, status: number[] = [200]) => {
      const response = await ctx.api("POST", "/api/extensions/install", { agentId: leadId, body });
      expectStatus(response, status, "install workflow package");
      if (response.status === 200)
        ids.add(asString(asRecord(asRecord(response.json).extension).id, "installation id"));
      return response;
    };
    const action = async (id: string, operation: string) => {
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/${operation}`, { agentId: leadId }),
        [200],
        operation,
      );
    };
    const signal = async (runId: string) => {
      expectStatus(
        await ctx.api("POST", `/api/workflow-runs/${runId}/events`, { body: { name: eventName } }),
        [200],
        "resume managed run",
      );
    };
    try {
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow local fixture install");
      flagId = asString(asRecord(flag.json).id, "flag id");
      expect(
        await pollUntil(
          async () => {
            const response = await ctx.api("POST", "/api/extensions/install", {
              agentId: leadId,
              body: { manifest, files },
            });
            if (response.status !== 200) return false;
            ids.add(asString(asRecord(asRecord(response.json).extension).id, "installation id"));
            return true;
          },
          15_000,
          250,
        ),
        "inline configuration did not reload",
      );
      const id = [...ids][0]!;
      await action(id, "enable");
      const workflowId = ctx.db.get<{ assetId: string }>(
        sql`SELECT "assetId" FROM extension_assets WHERE "extensionId" = ${id} AND kind = 'workflow'`,
      )!.assetId;
      const sim = await ctx.startAgent({
        agentId: workerId,
        onTask: () => ({ status: "completed", output: "worker result" }),
      });
      try {
        const run = await triggerWorkflow(ctx, workflowId, {}, { agentId: workerId, wait: false });
        runs.add(run.runId);
        await waitForStep(ctx, run.runId, "hold", "waiting");
        await signal(run.runId);
        const detail = await expectRunStatus(ctx, run.runId, "completed");
        expect(outputOf(detail, "branch").port === "true", "code-match exposed a host capability");
        expect(outputOf(detail, "fan").okCount === 2, "managed fan-out did not complete");
        expect(outputOf(detail, "validate").pass === true, "managed schema validation did not run");
        const probe = asRecord(outputOf(detail, "probe").result);
        expect(asRecord(probe.tasks).success === false, "task nodes granted SDK task reads");
        expect(
          asRecord(asRecord(probe.state).data).namespace === `extension:${id}`,
          "script borrowed an agent identity",
        );
        const tasks = ctx.db.query<{ id: string; agentId: string; creatorAgentId: string | null }>(
          sql`SELECT id, "agentId", "creatorAgentId" FROM agent_tasks WHERE "workflowRunId" = ${run.runId}`,
        );
        expect(
          tasks.length === 2 &&
            tasks.every((task) => task.agentId === workerId && task.creatorAgentId === null),
          "task execution borrowed the caller or creator",
        );
        for (const task of tasks) {
          const origin = ctx.db.get<{ extensionId: string; version: number }>(
            sql`SELECT "extensionId", version FROM extension_origins WHERE kind = 'task' AND "entityId" = ${task.id}`,
          );
          expect(
            origin?.extensionId === id && origin.version === 1,
            "task lost durable extension origin",
          );
        }
        await ctx.restartSut();
        for (const task of tasks)
          expect(
            ctx.db.get(
              sql`SELECT 1 FROM extension_origins WHERE kind = 'task' AND "entityId" = ${task.id} AND "extensionId" = ${id}`,
            ),
            "restart lost task origin",
          );
      } finally {
        await sim.stop();
      }

      const parked = await triggerWorkflow(ctx, workflowId, {}, { agentId: workerId, wait: false });
      runs.add(parked.runId);
      await waitForStep(ctx, parked.runId, "hold", "waiting");
      await action(id, "disable");
      await signal(parked.runId);
      const disabled = await expectRunStatus(ctx, parked.runId, "failed");
      expect(
        !disabled.steps.some((step) => step.nodeId === "fan"),
        "disabled extension dispatched tasks",
      );
      await action(id, "enable");
      const stale = await triggerWorkflow(ctx, workflowId, {}, { agentId: workerId, wait: false });
      runs.add(stale.runId);
      await waitForStep(ctx, stale.runId, "hold", "waiting");
      await install({ manifest: { ...manifest, version: "2.0.0" }, files });
      expectStatus(
        await ctx.api("POST", `/api/extensions/${id}/activate-version`, {
          agentId: leadId,
          body: { version: 2 },
        }),
        [200],
        "activate new version",
      );
      await signal(stale.runId);
      const obsolete = await expectRunStatus(ctx, stale.runId, "failed");
      expect(
        !obsolete.steps.some((step) => step.nodeId === "fan"),
        "stale extension dispatched tasks",
      );

      const rejectedNodes = [
        {
          id: "notify",
          type: "notify",
          config: { channel: "slack", target: "C-unsafe", template: "blocked" },
        },
        { id: "script", type: "script", config: { runtime: "bash", script: "echo blocked" } },
        {
          id: "validate",
          type: "validate",
          config: { targetNodeId: "prior", prompt: "Check this" },
        },
        {
          id: "fan",
          type: "foreach",
          config: {
            over: [{ id: "a" }],
            itemKey: "id",
            body: { type: "notify", config: { channel: "swarm", template: "blocked" } },
          },
        },
        {
          id: "validated",
          type: "property-match",
          config: { conditions: [{ field: "trigger.ok", op: "eq", value: true }] },
          validation: { executor: "raw-llm", config: { prompt: "blocked" } },
        },
      ];
      for (const [index, node] of rejectedNodes.entries()) {
        const rejectedName = `${name}-rejected-${index}`;
        const response = await install(
          {
            manifest: {
              name: rejectedName,
              description: "Unsupported node fixture",
              version: "1.0.0",
              runtime: "api",
              assets: { workflows: [{ file: "workflow.json" }] },
            },
            files: {
              "workflow.json": JSON.stringify({
                name: `${rejectedName}-flow`,
                definition: { nodes: [node] },
              }),
            },
          },
          [400],
        );
        expect(
          JSON.stringify(response.json).includes(node.id),
          "unsupported node diagnostic omitted its node",
        );
        expect(
          !ctx.db.get(sql`SELECT 1 FROM extensions WHERE name = ${rejectedName}`),
          "failed preflight created an installation",
        );
      }
    } finally {
      for (const runId of runs) await ctx.api("POST", `/api/workflow-runs/${runId}/cancel`);
      for (const id of ids) {
        await ctx.api("POST", `/api/extensions/${id}/disable`, { agentId: leadId });
        await ctx.api("DELETE", `/api/extensions/${id}`, { agentId: leadId });
      }
      if (flagId) await ctx.api("DELETE", `/api/config/${flagId}`);
      await retireAgent(ctx, leadId);
    }
  },
};

export const workflowLegacyPrincipal: Scenario = {
  name: "workflow-legacy-principal",
  order: 361,
  run: checkHistoricalPrincipals,
};

async function checkHistoricalPrincipals(ctx: ScenarioContext): Promise<void> {
  const retiredId = crypto.randomUUID();
  const deletedWorkerId = crypto.randomUUID();
  const foreignExtensionId = crypto.randomUUID();
  const ownerExtensionId = crypto.randomUUID();
  const childWorkflowId = crypto.randomUUID();
  const startedChildWorkflowId = crypto.randomUUID();
  const crashRunId = crypto.randomUUID();
  const crashStepId = crypto.randomUUID();
  const cases = [
    null,
    "invalid JSON",
    JSON.stringify({ ok: true, agentId: 7 }),
    JSON.stringify({ ok: true, extension: { extensionId: "other", version: 1 } }),
    JSON.stringify({ kind: "extension", extensionId: "other", version: 1 }),
    JSON.stringify({ kind: "extension", extensionId: "", version: 1 }),
    JSON.stringify({ kind: "extension", extensionId: "other", version: 0 }),
    JSON.stringify({ kind: "extension", extensionId: "other", version: 1, ok: true }),
    JSON.stringify({ ok: true, agentId: retiredId }),
    JSON.stringify({ ok: true, agentId: crypto.randomUUID() }),
    JSON.stringify({ kind: "extension", extensionId: foreignExtensionId, version: 1 }),
    JSON.stringify({ ok: true }),
  ];
  const eventName = `legacy.workflow.${ctx.nonce}`;
  const edited = editDbFixture(
    await loadDbFixture("base-db"),
    "workflow-principal-review",
    (db) => {
      db.run(
        `INSERT INTO extension_identity_retirements (id, extensionName, agentSnapshot, defaultLinks, createdAt) VALUES (?, ?, '{}', '[]', ?)`,
        [retiredId, "removed-package", new Date().toISOString()],
      );
      const definitionAt = (index: number) => ({
        onNodeFailure: "fail",
        nodes: [
          {
            id: "hold",
            type: "wait",
            config: { mode: "event", eventName },
            next: { event: "unsafe" },
          },
          index === cases.length + 2
            ? { id: "unsafe", type: "swarm-script", config: { scriptName: "no-operator" } }
            : index === 0
              ? { id: "unsafe", type: "sub-workflow", config: { workflowId: childWorkflowId } }
              : { id: "unsafe", type: "agent-task", config: { template: "historical task" } },
        ],
      });
      const ownerName = `legacy-owner-${ctx.nonce}`;
      const workflowNameAt = (index: number) => `${ownerName}-principal-${index}`;
      const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
      // The released writer hashed the manifest in schema order and sorted the file paths.
      for (const extensionId of [foreignExtensionId, ownerExtensionId]) {
        const owner = extensionId === ownerExtensionId;
        const name = owner ? ownerName : `foreign-${ctx.nonce}`;
        const files = Object.fromEntries(
          (owner ? [cases.length - 2, cases.length - 1] : [0]).map((index) => [
            `flow-${index}.json`,
            JSON.stringify({
              name: owner ? workflowNameAt(index) : `${name}-control`,
              definition: definitionAt(index),
            }),
          ]),
        );
        const manifest = {
          name,
          description: "Historical ownership fixture",
          version: "1.0.0",
          runtime: "api",
          assets: { workflows: Object.keys(files).map((file) => ({ file })) },
        };
        const contentHash = digest(JSON.stringify({ manifest, files }));
        db.run(
          "INSERT INTO extensions (id, name, manifestJson, contentHash, enabled, status) VALUES (?, ?, ?, ?, 1, 'enabled')",
          [extensionId, name, JSON.stringify(manifest), contentHash],
        );
        db.run(
          "INSERT INTO extension_versions (id, extensionId, version, manifestJson, filesJson, contentHash) VALUES (?, ?, 1, ?, ?, ?)",
          [
            crypto.randomUUID(),
            extensionId,
            JSON.stringify(manifest),
            JSON.stringify(files),
            contentHash,
          ],
        );
      }
      const ordinaryCaller = crypto.randomUUID();
      db.run(
        "INSERT INTO agents (id, name, status, isLead, role, createdAt, lastUpdatedAt) VALUES (?, ?, 'idle', 0, 'worker', ?, ?)",
        [
          ordinaryCaller,
          `ordinary-legacy-${ctx.nonce}`,
          new Date().toISOString(),
          new Date().toISOString(),
        ],
      );
      db.run(
        "INSERT INTO agent_history (id, agent_id, event, actor_ref, reason, snapshot_json, created_at) VALUES (?, ?, 'deleted', 'op:fixture', 'Deleted ordinary worker', ?, ?)",
        [
          crypto.randomUUID(),
          deletedWorkerId,
          JSON.stringify({ id: deletedWorkerId, role: "worker" }),
          new Date().toISOString(),
        ],
      );
      db.run("INSERT INTO workflows (id, name, definition) VALUES (?, ?, ?)", [
        childWorkflowId,
        `${ownerName}-child`,
        JSON.stringify({ nodes: [{ id: "child", type: "agent-task", config: { template: "x" } }] }),
      ]);
      // A crash stopped this step after it started its child and before the step parked.
      const childEvent = `${eventName}.child`;
      const crashWorkflowId = crypto.randomUUID();
      const startedChildRunId = crypto.randomUUID();
      const startedChildStepId = crypto.randomUUID();
      db.run("INSERT INTO workflows (id, name, definition) VALUES (?, ?, ?)", [
        startedChildWorkflowId,
        `${ownerName}-started-child`,
        JSON.stringify({
          nodes: [{ id: "pause", type: "wait", config: { mode: "event", eventName: childEvent } }],
        }),
      ]);
      db.run("INSERT INTO workflows (id, name, definition) VALUES (?, ?, ?)", [
        crashWorkflowId,
        `${ownerName}-crash`,
        JSON.stringify({
          onNodeFailure: "fail",
          nodes: [
            { id: "unsafe", type: "sub-workflow", config: { workflowId: startedChildWorkflowId } },
          ],
        }),
      ]);
      db.run(
        "INSERT INTO workflow_runs (id, workflowId, status, context, principal) VALUES (?, ?, 'running', '{}', NULL)",
        [crashRunId, crashWorkflowId],
      );
      db.run(
        "INSERT INTO workflow_run_steps (id, runId, nodeId, nodeType, status) VALUES (?, ?, 'unsafe', 'sub-workflow', 'running')",
        [crashStepId, crashRunId],
      );
      db.run(
        "INSERT INTO workflow_runs (id, workflowId, status, context, parentStepId, parentStepAttempt) VALUES (?, ?, 'waiting', '{}', ?, 0)",
        [startedChildRunId, startedChildWorkflowId, crashStepId],
      );
      db.run(
        "INSERT INTO workflow_run_steps (id, runId, nodeId, nodeType, status) VALUES (?, ?, 'pause', 'wait', 'waiting')",
        [startedChildStepId, startedChildRunId],
      );
      db.run(
        "INSERT INTO wait_states (id, workflowRunId, workflowRunStepId, mode, eventName, eventScope) VALUES (?, ?, ?, 'event', ?, 'run')",
        [crypto.randomUUID(), startedChildRunId, startedChildStepId, childEvent],
      );
      const deletedWorker = JSON.stringify({ ok: true, agentId: deletedWorkerId });
      return [...cases, null, deletedWorker, deletedWorker].map((principal, index) => {
        const workflowId = crypto.randomUUID();
        const runId = crypto.randomUUID();
        const stepId = crypto.randomUUID();
        const definition = definitionAt(index);
        const workflowName = workflowNameAt(index);
        db.run("INSERT INTO workflows (id, name, definition) VALUES (?, ?, ?)", [
          workflowId,
          workflowName,
          JSON.stringify(definition),
        ]);
        if (index === cases.length - 2 || index === cases.length - 1) {
          // Old workflow hashes included the operator defaults. Keep the fixture independent of the current writer.
          const content = {
            name: workflowName,
            definition,
            description: null,
            triggers: [],
            cooldown: null,
            input: null,
            triggerSchema: null,
          };
          const hash = digest(
            JSON.stringify(content, (_key, v) =>
              v && typeof v === "object" && !Array.isArray(v)
                ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
                : v,
            ),
          );
          db.run(
            "INSERT INTO extension_assets (id, extensionId, kind, assetId, name, seededHash) VALUES (?, ?, 'workflow', ?, ?, ?)",
            [crypto.randomUUID(), ownerExtensionId, workflowId, workflowName, hash],
          );
        }
        db.run(
          "INSERT INTO workflow_runs (id, workflowId, status, context, principal, triggeredByAgentId) VALUES (?, ?, 'waiting', '{}', ?, ?)",
          [runId, workflowId, principal, index === cases.length ? ordinaryCaller : null],
        );
        db.run(
          "INSERT INTO workflow_run_steps (id, runId, nodeId, nodeType, status) VALUES (?, ?, 'hold', 'wait', 'waiting')",
          [stepId, runId],
        );
        db.run(
          "INSERT INTO wait_states (id, workflowRunId, workflowRunStepId, mode, eventName, eventScope) VALUES (?, ?, ?, 'event', ?, 'run')",
          [crypto.randomUUID(), runId, stepId, eventName],
        );
        return runId;
      });
    },
    { migrate: true },
  );
  const fixture = await ctx.startFixtureSut(edited.fixture);
  const fctx = { ...ctx, api: fixture.api, db: fixture.db };
  try {
    for (const id of [foreignExtensionId, ownerExtensionId]) {
      expect(
        fixture.db.get(sql`SELECT 1 FROM extensions WHERE id = ${id} AND status = 'enabled'`),
        "historical installation failed to load",
      );
    }
    expect(
      fixture.db.query(
        sql`SELECT id FROM extension_assets WHERE "extensionId" = ${ownerExtensionId} AND state='managed'`,
      ).length === 2,
      "historical workflows lost their verified owner",
    );
    for (const [index, runId] of edited.result.entries()) {
      expectStatus(
        await fixture.api("POST", `/api/workflow-runs/${runId}/events`, {
          body: { name: eventName },
        }),
        [200],
        "resume historical run",
      );
      if (index === cases.length + 2) {
        const failed = await expectRunStatus(fctx, runId, "failed");
        expect(
          JSON.stringify(failed).includes("pinned worker has been deleted"),
          "deleted worker reached script lookup",
        );
        continue;
      }
      await waitForStep(fctx, runId, "unsafe", "waiting");
      const detail = await getRunDetail(fctx, runId);
      if (index >= cases.length) {
        expect(
          fixture.db.get(sql`SELECT 1 FROM agent_tasks WHERE "workflowRunId" = ${runId}`),
          "ordinary legacy caller lost task execution",
        );
        expect(
          !String(detail.run.error ?? "").includes("caller review"),
          "verifiable ordinary caller paused",
        );
        continue;
      }
      expect(
        detail.run.status === "waiting" && String(detail.run.error).includes("caller review"),
        `historical identity ${index} did not pause visibly`,
      );
      expect(
        !fixture.db.get(sql`SELECT 1 FROM agent_tasks WHERE "workflowRunId" = ${runId}`),
        "historical identity dispatched a task",
      );
    }
    // Recovery must not read the child that caller review never started as a deleted child.
    const pausedChild = edited.result[0]!;
    expectStatus(await fixture.api("POST", "/api/heartbeat/sweep"), [200], "run recovery");
    const review = await getRunDetail(fctx, pausedChild);
    expect(
      review.run.status === "waiting" &&
        String(review.run.error).includes("caller review") &&
        review.steps.some((step) => step.nodeId === "unsafe" && step.status === "waiting"),
      `recovery settled a sub-workflow step that waits for caller review: ${review.run.status} ${String(review.run.error)}`,
    );
    expect(
      !fixture.db.get(sql`SELECT 1 FROM workflow_runs WHERE "workflowId" = ${childWorkflowId}`),
      "caller review started the child workflow",
    );
    // Boot recovery pauses the crashed step for caller review after its child started.
    // The deletion of that child must still settle the step.
    await waitForStep(fctx, crashRunId, "unsafe", "waiting");
    const crashed = await getRunDetail(fctx, crashRunId);
    expect(
      crashed.run.status === "waiting" && String(crashed.run.error).includes("caller review"),
      `recovery did not pause the started sub-workflow step: ${crashed.run.status} ${String(crashed.run.error)}`,
    );
    expect(
      fixture.db.get(sql`SELECT 1 FROM workflow_runs WHERE "parentStepId" = ${crashStepId}`),
      "the paused step lost its started child run",
    );
    expectStatus(
      await fixture.api("DELETE", `/api/workflows/${startedChildWorkflowId}`),
      [204],
      "delete the started child workflow",
    );
    expectStatus(await fixture.api("POST", "/api/heartbeat/sweep"), [200], "rerun recovery");
    const settled = await expectRunStatus(fctx, crashRunId, "failed");
    expect(
      settled.run.error === `Child workflow run of step ${crashStepId} was deleted`,
      `the deleted child did not settle the paused step: ${String(settled.run.error)}`,
    );
  } finally {
    await fixture.stop();
  }
}
