// A node output Postgres `jsonb` refuses (a lone surrogate from text cut inside an
// emoji) must settle the run once. It used to roll back the checkpoint and leave the
// step `running`, so every recovery sweep ran the node again in a new step.
import { asRecord, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createWorkflow, registerWorker, triggerWorkflow, waitForRun } from "./workflow-helpers";

async function runScriptNode(
  ctx: ScenarioContext,
  workerId: string,
  label: string,
  result: string,
) {
  const scriptName = `e2e-wf-${label}-${ctx.nonce}`;
  const upsert = await ctx.api("POST", "/api/scripts/upsert", {
    agentId: workerId,
    body: {
      name: scriptName,
      scope: "agent",
      description: `e2e: return ${label}`,
      source: `export default async () => (${result});`,
    },
  });
  expectStatus(upsert, [200], `upsert the ${label} script`);
  const workflowId = await createWorkflow(
    ctx,
    `wf-${label}`,
    { nodes: [{ id: "emit", type: "swarm-script", config: { scriptName, scope: "agent" } }] },
    {},
    workerId,
  );
  const { runId } = await triggerWorkflow(ctx, workflowId, {}, { agentId: workerId });
  const detail = await waitForRun(ctx, runId, ["completed", "failed"], 30_000, label);
  const steps = detail.steps.filter((step) => step.nodeId === "emit");
  expect(steps.length === 1, `${label}: one step for the node, got ${steps.length}`);
  return { run: detail.run, step: steps[0]! };
}

export const workflowJsonbUnsafeOutput: Scenario = {
  name: "workflow-jsonb-unsafe-output",
  order: 329,
  async run(ctx) {
    const workerId = await registerWorker(ctx, "wf-jsonb");

    // A lone surrogate in a string value is stored as U+FFFD and the run completes.
    const value = await runScriptNode(ctx, workerId, "lone-value", '{ text: "eyes \\ud83d" }');
    expect(
      value.run.status === "completed" && value.step.status === "completed",
      `lone surrogate value: run ${String(value.run.status)}, step ${String(value.step.status)} ${String(value.step.error ?? "")}`,
    );
    // The display copy of the run context keeps the text and marks the cut with U+FFFD.
    const emitted = asRecord(asRecord(asRecord(value.run.context).emit).result);
    expect(
      emitted.text === "eyes \uFFFD",
      `lone surrogate value: run context emit.result.text is ${JSON.stringify(emitted.text)}, want "eyes \\uFFFD"`,
    );

    // A key is stored as given. Postgres refuses it: the step and the run fail with
    // the error instead of looping. SQLite stores it and completes.
    const key = await runScriptNode(ctx, workerId, "lone-key", '{ ["\\ud83d"]: 1 }');
    const want = ctx.db.engine === "postgres" ? "failed" : "completed";
    expect(
      key.run.status === want &&
        key.step.status === want &&
        (want === "completed" || String(key.step.error).includes("json")),
      `lone surrogate key: want ${want}, run ${String(key.run.status)}, step ${String(key.step.status)} ${String(key.step.error ?? "")}`,
    );
  },
};
