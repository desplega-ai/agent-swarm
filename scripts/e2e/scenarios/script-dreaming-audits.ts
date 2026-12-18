import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { claimTask, createAssignedTask, registerWorker } from "./core-helpers";
import { expectRunOk, getLead, runScript } from "./script-helpers";
import {
  createWorkflow,
  deleteWorkflowQuietly,
  outputOf,
  triggerWorkflow,
  waitForRun,
} from "./workflow-helpers";

const AUDITS = [
  "failure-taxonomy",
  "script-latency-headroom",
  "script-storm-scan",
  "stalled-approvals-scan",
  "workflow-silent-gate-scan",
  "context-budget-gate",
];

/**
 * Flow `dreaming-audits`: the six seeded audit scripts run on either engine with their default
 * args, the seeded dreaming workflow runs each one as a node before gather, and gather reads
 * that node's result. failure-taxonomy classifies with classes configured in KV.
 */
export const scriptDreamingAudits: Scenario = {
  name: "script-dreaming-audits",
  order: 509,
  async run(ctx) {
    const leadId = await getLead(ctx);

    // ── wiring: audit-<name> nodes chained in order, the last one hands off to gather ──
    const list = await ctx.api("GET", "/api/workflows?fields=full&limit=500");
    expectStatus(list, [200], "list workflows");
    const dreaming = (Array.isArray(list.json) ? list.json.map(asRecord) : []).find(
      (w) => w.name === "dreaming",
    );
    expect(dreaming !== undefined, "the seeded dreaming workflow is missing");
    const nodes = asRecords(asRecord(dreaming.definition), "nodes");
    AUDITS.forEach((name, i) => {
      const node = nodes.find((n) => n.id === `audit-${name}`);
      const config = asRecord(node?.config);
      expect(
        node?.type === "swarm-script" && config.scriptName === name && config.scope === "global",
        `dreaming runs ${name} as a global swarm-script node, got ${JSON.stringify(node)}`,
      );
      const next = i + 1 < AUDITS.length ? `audit-${AUDITS[i + 1]}` : "gather";
      expect(node.next === next, `audit-${name} hands off to ${next}, got ${String(node.next)}`);
    });
    expect(
      !nodes.some((n) => n.next === `audit-${AUDITS[0]}`),
      "the first audit is the entry node",
    );

    // ── failure-taxonomy reads swarm-specific classes from KV ─────────────────────────
    const needle = `e2e audit stop ${ctx.nonce}`;
    expectStatus(
      await ctx.api("PUT", `/api/kv/_/failure-taxonomy/${encodeURIComponent("v1/classes")}`, {
        agentId: leadId,
        body: {
          value: [{ key: "e2e_correct_stop", benign: true, needles: [needle] }, { key: "" }],
          valueType: "json",
        },
      }),
      [200],
      "write failure-taxonomy classes",
    );
    const workerId = await registerWorker(ctx, "audit");
    const taskId = await createAssignedTask(ctx, workerId, `audit fixture ${ctx.nonce}`);
    await claimTask(ctx, workerId, taskId);
    expectStatus(
      await ctx.api("POST", `/api/tasks/${taskId}/finish`, {
        agentId: workerId,
        body: { status: "failed", failureReason: `Stopped: ${needle.toUpperCase()}` },
      }),
      [200],
      "fail the fixture task",
    );

    // ── every audit runs clean with its default args ─────────────────────────────────
    const results: Record<string, Record<string, unknown>> = {};
    for (const name of AUDITS) {
      const run = await runScript(ctx, leadId, { name, scope: "global", args: {} }, `run ${name}`);
      expectRunOk(run, name);
      results[name] = asRecord(run.result);
      expect(
        typeof asRecord(results[name].controls) === "object",
        `${name} reports its controls, got ${JSON.stringify(run.result).slice(0, 300)}`,
      );
    }
    const taxonomy = results["failure-taxonomy"]!;
    const worker = asRecords(taxonomy, "perAgent").find(
      (p) => asRecord(p.breakdown).e2e_correct_stop === 1,
    );
    expect(
      worker !== undefined && Number(worker.benign) >= 1,
      `the configured class claims the fixture row case-insensitively, got ${JSON.stringify(taxonomy.perAgent).slice(0, 400)}`,
    );
    const config = asRecord(asRecord(taxonomy.controls).config);
    expect(
      JSON.stringify(config.configuredClasses) === JSON.stringify(["e2e_correct_stop"]) &&
        Array.isArray(config.invalid) &&
        config.invalid.length === 1 &&
        config.ok === false,
      `an invalid configured class is reported and fails the config control, got ${JSON.stringify(config)}`,
    );
    expect(
      typeof results["context-budget-gate"]!.pass === "boolean",
      "context-budget-gate has a verdict",
    );
    expect(
      typeof results["script-storm-scan"]!.stormCount === "number",
      "script-storm-scan counts storms",
    );
    expect(
      typeof asRecord(results["stalled-approvals-scan"]!.counts) === "object",
      "stalled-approvals-scan counts approvals",
    );
    expect(
      Array.isArray(results["workflow-silent-gate-scan"]!.silent),
      "the silent-gate scan lists gates",
    );
    expect(
      Array.isArray(results["script-latency-headroom"]!.regressedAfterChange),
      "script-latency-headroom lists regressions",
    );

    // ── gather reads this run's audit node, else the latest standalone run ────────────
    const workflowId = await createWorkflow(
      ctx,
      "audit-gather",
      {
        nodes: [
          {
            id: "audit-context-budget-gate",
            type: "swarm-script",
            config: { scriptName: "context-budget-gate", scope: "global", args: {} },
            next: "gather",
          },
          {
            id: "gather",
            type: "swarm-script",
            inputs: { runId: "run.id" },
            config: {
              scriptName: "dreaming-gather",
              scope: "global",
              timeoutMs: 240_000,
              args: { runId: "{{runId}}", days: 1, dryRun: true, minTasks: 1 },
            },
          },
        ],
      },
      {},
      leadId,
    );
    try {
      const { runId } = await triggerWorkflow(ctx, workflowId, {}, { agentId: leadId });
      const detail = await waitForRun(ctx, runId, "completed", 120_000, "audit-gather run");
      const audits = asRecord(asRecord(asRecord(outputOf(detail, "gather").result).swarm).audits);
      const fromRun = asRecord(audits.contextBudget);
      expect(
        fromRun.source === "run" && typeof fromRun.pass === "boolean",
        `gather reads the audit node of its own run, got ${JSON.stringify(fromRun)}`,
      );
      expect(
        asRecord(audits.storms).source === "cached",
        `an audit with no node falls back to its standalone run, got ${JSON.stringify(audits.storms)}`,
      );
    } finally {
      await deleteWorkflowQuietly(ctx, workflowId);
    }

    // The node above left a newer script_runs row with no output: the cache skips it.
    const standalone = await runScript(
      ctx,
      leadId,
      { name: "dreaming-gather", scope: "global", args: { days: 1, dryRun: true } },
      "standalone gather",
    );
    expectRunOk(standalone, "standalone gather");
    const cached = asRecord(
      asRecord(asRecord(asRecord(standalone.result).swarm).audits).contextBudget,
    );
    expect(
      cached.source === "cached" && typeof cached.pass === "boolean",
      `the cache reads the last run with output, got ${JSON.stringify(cached)}`,
    );

    // The runs above are now in the latency window: the rollup reads them on this engine.
    const latency = await runScript(
      ctx,
      leadId,
      { name: "script-latency-headroom", scope: "global", args: {} },
      "latency over the audit runs",
    );
    expectRunOk(latency, "latency over the audit runs");
    const latencyControls = asRecord(asRecord(latency.result).controls);
    expect(
      Number(latencyControls.rowsProcessed) >= AUDITS.length &&
        latencyControls.rowsProcessed === latencyControls.rowsCounted &&
        latencyControls.evidenceRowsOk === true,
      `the rollup reads every audit run, got ${JSON.stringify(latencyControls)}`,
    );
  },
};
