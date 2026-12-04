// A workflow swarm-script step writes one thin script_runs row (status, timing,
// error, a pointer to its run and step), so workflow-driven runs show up in the
// Script runs list. `source=workflow|direct` splits them from every other run.
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerLead, retireAgent } from "./core-helpers";
import {
  createWorkflow,
  deleteWorkflowQuietly,
  expectRunStatus,
  stepOf,
  triggerWorkflow,
} from "./workflow-helpers";

async function upsertScript(ctx: ScenarioContext, agentId: string, name: string, source: string) {
  const upsert = await ctx.api("POST", "/api/scripts/upsert", {
    agentId,
    body: { name, scope: "agent", description: "e2e: workflow step run row", source },
  });
  expectStatus(upsert, [200], `upsert script ${name}`);
}

async function listRuns(ctx: ScenarioContext, scriptName: string, source: string) {
  const query = new URLSearchParams({ scriptName, source }).toString();
  const response = await ctx.api("GET", `/api/script-runs?${query}`);
  expectStatus(response, [200], `list ${source} runs of ${scriptName}`);
  const body = asRecord(response.json);
  return { total: Number(body.total), runs: (body.runs as unknown[]).map(asRecord) };
}

export const workflowScriptNodeRunRow: Scenario = {
  name: "workflow-script-node-run-row",
  order: 359,
  async run(ctx) {
    const leadId = await registerLead(ctx, "wf-run-row");
    const okScript = `e2e-step-ok-${ctx.nonce}`;
    const failScript = `e2e-step-fail-${ctx.nonce}`;
    const marker = `boom-${ctx.nonce}`;
    let workflowId: string | undefined;

    try {
      await upsertScript(ctx, leadId, okScript, "export default async () => ({ ok: true });");
      await upsertScript(
        ctx,
        leadId,
        failScript,
        `export default async () => { throw new Error(${JSON.stringify(marker)}); };`,
      );
      workflowId = await createWorkflow(
        ctx,
        "wf-run-row",
        {
          nodes: [
            { id: "ok", type: "swarm-script", config: { scriptName: okScript }, next: "fail" },
            { id: "fail", type: "swarm-script", config: { scriptName: failScript } },
          ],
        },
        {},
        leadId,
      );
      const { runId } = await triggerWorkflow(ctx, workflowId, {}, { agentId: leadId });
      const detail = await expectRunStatus(ctx, runId, "failed");

      // Success: one row that points at its run and step, with no copied output.
      const ok = await listRuns(ctx, okScript, "workflow");
      expect(ok.total === 1, `ok step rows: ${JSON.stringify(ok).slice(0, 400)}`);
      const okRow = asRecord(ok.runs[0]);
      expect(
        okRow.status === "completed" &&
          okRow.workflowRunId === runId &&
          okRow.sourceStepId === stepOf(detail, "ok").id &&
          typeof okRow.finishedAt === "string",
        `ok step row: ${JSON.stringify(okRow)}`,
      );
      const okDetail = await ctx.api("GET", `/api/script-runs/${asString(okRow.id, "row id")}`);
      expectStatus(okDetail, [200], "read ok step row");
      const okRun = asRecord(asRecord(okDetail.json).run);
      expect(
        okRun.workflowRunId === runId && okRun.output === undefined && okRun.args === null,
        `ok step row detail is not thin: ${okDetail.text.slice(0, 400)}`,
      );

      // Failure: the row carries the step's error.
      const fail = await listRuns(ctx, failScript, "workflow");
      expect(fail.total === 1, `fail step rows: ${JSON.stringify(fail).slice(0, 400)}`);
      const failRow = asRecord(fail.runs[0]);
      expect(
        failRow.status === "failed" &&
          failRow.workflowRunId === runId &&
          failRow.sourceStepId === stepOf(detail, "fail").id &&
          String(failRow.error).includes(marker),
        `fail step row: ${JSON.stringify(failRow)}`,
      );

      // `direct` excludes step rows; a direct run of the same script lands there.
      expect((await listRuns(ctx, okScript, "direct")).total === 0, "step row listed as direct");
      const direct = await ctx.api("POST", "/api/scripts/run", {
        agentId: leadId,
        body: { name: okScript, args: {} },
      });
      expectStatus(direct, [200], "direct run");
      const directRuns = await listRuns(ctx, okScript, "direct");
      expect(
        directRuns.total === 1 && directRuns.runs[0]?.workflowRunId === undefined,
        `direct rows: ${JSON.stringify(directRuns).slice(0, 400)}`,
      );
      expect((await listRuns(ctx, okScript, "workflow")).total === 1, "direct run listed as step");
    } finally {
      if (workflowId) await deleteWorkflowQuietly(ctx, workflowId);
      await retireAgent(ctx, leadId);
    }
  },
};
