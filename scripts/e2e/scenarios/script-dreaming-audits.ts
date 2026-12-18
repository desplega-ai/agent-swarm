import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { claimTask, createAssignedTask, registerWorker } from "./core-helpers";
import { expectRunOk, getLead, runScript } from "./script-helpers";
import {
  createWorkflow,
  deleteWorkflowQuietly,
  outputOf,
  stepOf,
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
 * args. The seeded dreaming workflow runs them one at a time in a collect-outcomes foreach before
 * gather: a failed audit does not stop the rest, and gather reads each item's result or falls back
 * to the script's cache. failure-taxonomy classifies with classes configured in KV.
 */
export const scriptDreamingAudits: Scenario = {
  name: "script-dreaming-audits",
  order: 509,
  async run(ctx) {
    const leadId = await getLead(ctx);

    // ── wiring: one serial `audits` foreach that records a failed item and hands off to gather ──
    const list = await ctx.api("GET", "/api/workflows?fields=full&limit=500");
    expectStatus(list, [200], "list workflows");
    const dreaming = (Array.isArray(list.json) ? list.json.map(asRecord) : []).find(
      (w) => w.name === "dreaming",
    );
    expect(dreaming !== undefined, "the seeded dreaming workflow is missing");
    const nodes = asRecords(asRecord(dreaming.definition), "nodes");
    const seededAudits = nodes.find((n) => n.id === "audits");
    const auditsConfig = asRecord(seededAudits?.config);
    const body = asRecord(auditsConfig.body);
    const bodyConfig = asRecord(body.config);
    expect(
      seededAudits?.type === "foreach" &&
        auditsConfig.failurePolicy === "collect-outcomes" &&
        auditsConfig.concurrency === 1 &&
        auditsConfig.itemKey === "name" &&
        JSON.stringify(asRecords(auditsConfig, "over").map((i) => i.name)) ===
          JSON.stringify(AUDITS) &&
        body.type === "swarm-script" &&
        bodyConfig.scriptName === "{{item.name}}" &&
        bodyConfig.scope === "global" &&
        seededAudits.next === "gather",
      `dreaming runs the audits as a serial collect-outcomes foreach into gather, got ${JSON.stringify(seededAudits)}`,
    );
    expect(!nodes.some((n) => n.next === "audits"), "the audits node is the entry node");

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

    // A refresh-lock timeout is a transient [auth-error]; a confirmed refresh rejection is not.
    const authWorker = await registerWorker(ctx, "audit-auth");
    for (const reason of [
      "[auth-error] Codex pool slot 1 [...e2e1] revalidation failed: timed out waiting for the refresh lock — transient, will retry on next task.",
      "[auth-error] Codex pool slot 1 [...e2e1] revalidation failed: refresh rejected (401 invalid_grant) — credential likely revoked; re-run codex-login for this slot.",
    ]) {
      const id = await createAssignedTask(ctx, authWorker, `audit auth fixture ${ctx.nonce}`);
      await claimTask(ctx, authWorker, id);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${id}/finish`, {
          agentId: authWorker,
          body: { status: "failed", failureReason: reason },
        }),
        [200],
        "fail the auth fixture task",
      );
    }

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
    const authRow = asRecords(taxonomy, "perAgent").find(
      (p) => p.agent === `core-audit-auth-${ctx.nonce}`,
    );
    const authBreakdown = asRecord(authRow?.breakdown);
    expect(
      authBreakdown.provider_auth_transient === 1 &&
        authBreakdown.provider_credential === 1 &&
        Number(authRow?.benign) === 1,
      `a refresh-lock timeout is transient and a confirmed rejection is a dead credential, got ${JSON.stringify(authRow)}`,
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

    // ── the seeded audits node runs into gather with its first audit forced to fail ────
    // Bad args fail failure-taxonomy's argsSchema; collect-outcomes records it, the later audits
    // still run, and gather reads their results while the failed one falls back to its cache.
    const over = asRecords(auditsConfig, "over").map((i) =>
      i.name === AUDITS[0] ? { ...i, args: { days: "not-a-number" } } : i,
    );
    const workflowId = await createWorkflow(
      ctx,
      "audit-gather",
      {
        nodes: [
          {
            id: "audits",
            type: "foreach",
            config: { ...auditsConfig, over },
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
      const detail = await waitForRun(ctx, runId, "completed", 180_000, "audit-gather run");
      const failed = stepOf(detail, `audits#${AUDITS[0]}`);
      expect(
        failed.status === "failed",
        `the forced audit failed, got ${String(failed.status)}: ${String(failed.error ?? "")}`,
      );
      for (const name of AUDITS.slice(1)) outputOf(detail, `audits#${name}`);
      const audits = asRecord(asRecord(asRecord(outputOf(detail, "gather").result).swarm).audits);
      const fromRun = asRecord(audits.contextBudget);
      expect(
        fromRun.source === "run" && typeof fromRun.pass === "boolean" && "controlsOk" in fromRun,
        `gather reads a later audit from its own run, got ${JSON.stringify(fromRun)}`,
      );
      expect(
        asRecord(audits.storms).source === "run",
        `every audit after the failed one ran, got ${JSON.stringify(audits.storms)}`,
      );
      expect(
        ["cached", "stale", "missing"].includes(String(asRecord(audits.failureTaxonomy).source)),
        `the failed audit falls back to its standalone run, got ${JSON.stringify(audits.failureTaxonomy)}`,
      );
    } finally {
      await deleteWorkflowQuietly(ctx, workflowId);
    }

    // The audit items above left newer script_runs rows with no output: the cache skips it.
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
