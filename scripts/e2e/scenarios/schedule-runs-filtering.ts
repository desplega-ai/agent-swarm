import { sql } from "../db";
// Schedule-scoped run attribution and HTTP filtering across script, workflow,
// implicit-schedule workflow, and agent-task schedules, plus anti-spoofing and pagination.
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { registerLead, retireAgent } from "./core-helpers";
import { expectRunOk, runScript, upsertScript } from "./script-helpers";
import {
  createWorkflow,
  deleteWorkflowQuietly,
  registerWorker,
  triggerWorkflow,
  waitForRun,
} from "./workflow-helpers";

const YEARLY = "0 3 1 1 *";

export const scheduleRunsFiltering: Scenario = {
  name: "schedule-runs-filtering",
  order: 354,
  async run(ctx) {
    const workerId = await registerWorker(ctx, "sched-runs");
    const leadId = await registerLead(ctx, "sched-runs-lead");
    const schedules: string[] = [];
    const workflows: string[] = [];
    const scriptName = `e2e-sched-runs-${ctx.nonce}`;

    try {
      // ── 1. Script schedules: scheduleId persistence and GET /api/script-runs?scheduleId= ──
      await upsertScript(ctx, leadId, {
        name: scriptName,
        scope: "global",
        source: "export default async function () {\n  return { ok: true };\n}\n",
        description: "schedule-runs-filtering fixture",
      });

      const unscheduledRun = await runScript(
        ctx,
        workerId,
        { name: scriptName },
        "unscheduled script run",
      );
      expectRunOk(unscheduledRun, "unscheduled script run");

      const scriptSchedAResp = await ctx.api("POST", "/api/schedules", {
        agentId: workerId,
        body: {
          name: `e2e-script-sched-a-${ctx.nonce}`,
          cronExpression: YEARLY,
          targetType: "script",
          scriptName,
        },
      });
      expectStatus(scriptSchedAResp, [201], "create script schedule A");
      const scriptSchedA = asString(asRecord(scriptSchedAResp.json).id, "script schedule A id");
      schedules.push(scriptSchedA);

      const scriptSchedBResp = await ctx.api("POST", "/api/schedules", {
        agentId: workerId,
        body: {
          name: `e2e-script-sched-b-${ctx.nonce}`,
          cronExpression: YEARLY,
          targetType: "script",
          scriptName,
        },
      });
      expectStatus(scriptSchedBResp, [201], "create script schedule B");
      const scriptSchedB = asString(asRecord(scriptSchedBResp.json).id, "script schedule B id");
      schedules.push(scriptSchedB);

      for (const id of [scriptSchedA, scriptSchedA, scriptSchedB]) {
        const ran = await ctx.api("POST", `/api/schedules/${id}/run`);
        expectStatus(ran, [200], `run script schedule ${id}`);
      }

      const scriptRunsA = await ctx.api(
        "GET",
        `/api/script-runs?scheduleId=${encodeURIComponent(scriptSchedA)}&limit=10`,
      );
      expectStatus(scriptRunsA, [200], "list script runs for schedule A");
      const scriptRunsARecord = asRecord(scriptRunsA.json);
      const scriptRunsARows = asRecords(scriptRunsA.json, "runs");
      expect(
        scriptRunsARecord.total === 2 &&
          scriptRunsARows.length === 2 &&
          scriptRunsARows.every(
            (run) => run.scheduleId === scriptSchedA && run.scriptName === scriptName,
          ),
        `schedule A should return 2 matching script runs: ${scriptRunsA.text.slice(0, 400)}`,
      );

      // Pagination on GET /api/script-runs?scheduleId=...
      const scriptPage1 = await ctx.api(
        "GET",
        `/api/script-runs?scheduleId=${encodeURIComponent(scriptSchedA)}&limit=1&offset=0`,
      );
      const scriptPage2 = await ctx.api(
        "GET",
        `/api/script-runs?scheduleId=${encodeURIComponent(scriptSchedA)}&limit=1&offset=1`,
      );
      expectStatus(scriptPage1, [200], "script runs page 1");
      expectStatus(scriptPage2, [200], "script runs page 2");
      const sp1Rows = asRecords(scriptPage1.json, "runs");
      const sp2Rows = asRecords(scriptPage2.json, "runs");
      expect(
        asRecord(scriptPage1.json).total === 2 &&
          asRecord(scriptPage2.json).total === 2 &&
          sp1Rows.length === 1 &&
          sp2Rows.length === 1 &&
          sp1Rows[0]?.id !== sp2Rows[0]?.id,
        "script runs scheduleId pagination preserves total and distinct rows",
      );

      const scriptRunsB = await ctx.api(
        "GET",
        `/api/script-runs?scheduleId=${encodeURIComponent(scriptSchedB)}&limit=10`,
      );
      expectStatus(scriptRunsB, [200], "list script runs for schedule B");
      expect(
        asRecord(scriptRunsB.json).total === 1 &&
          asRecords(scriptRunsB.json, "runs").every((run) => run.scheduleId === scriptSchedB),
        "schedule B should return 1 matching script run",
      );

      const scriptRunsNone = await ctx.api(
        "GET",
        `/api/script-runs?scheduleId=${encodeURIComponent(`nonexistent-${ctx.nonce}`)}&limit=10`,
      );
      expectStatus(scriptRunsNone, [200], "list script runs for unknown schedule");
      expect(
        asRecord(scriptRunsNone.json).total === 0 &&
          asRecords(scriptRunsNone.json, "runs").length === 0,
        "unknown scheduleId returns empty script runs",
      );

      const unscheduledScriptRow = ctx.db.get<{ scheduleId: string | null }>(
        sql`SELECT "scheduleId" FROM script_runs WHERE "scriptName" = ${scriptName} AND "scheduleId" IS NULL LIMIT 1`,
      );
      expect(unscheduledScriptRow !== null, "unscheduled script run keeps scheduleId null");

      // ── 2. Workflow schedules: scheduleId, anti-spoofing, and pagination ──
      const workflowId = await createWorkflow(
        ctx,
        "sched-runs-wf",
        {
          nodes: [{ id: "tick", type: "script", config: { runtime: "bash", script: "echo ok" } }],
        },
        {},
        workerId,
      );
      workflows.push(workflowId);

      const wfSchedAResp = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `e2e-wf-sched-a-${ctx.nonce}`,
          cronExpression: YEARLY,
          targetType: "workflow",
          workflowId,
        },
      });
      expectStatus(wfSchedAResp, [201], "create workflow schedule A");
      const wfSchedA = asString(asRecord(wfSchedAResp.json).id, "workflow schedule A id");
      schedules.push(wfSchedA);

      const wfSchedBResp = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `e2e-wf-sched-b-${ctx.nonce}`,
          cronExpression: YEARLY,
          targetType: "workflow",
          workflowId,
        },
      });
      expectStatus(wfSchedBResp, [201], "create workflow schedule B");
      const wfSchedB = asString(asRecord(wfSchedBResp.json).id, "workflow schedule B id");
      schedules.push(wfSchedB);

      const triggeredRunIds: string[] = [];
      for (const id of [wfSchedA, wfSchedA, wfSchedB]) {
        const ran = await ctx.api("POST", `/api/schedules/${id}/run`);
        expectStatus(ran, [200], `run workflow schedule ${id}`);
        const ids = asRecord(ran.json).workflowRunIds as string[];
        expect(Array.isArray(ids) && ids.length === 1, "workflow schedule run returns 1 run id");
        triggeredRunIds.push(ids[0] as string);
      }

      // Spoofed API trigger carrying triggerData.scheduleId must NOT be attributed to wfSchedA.
      const spoofed = await triggerWorkflow(ctx, workflowId, {
        triggerData: { scheduleId: wfSchedA },
      });
      triggeredRunIds.push(spoofed.runId);

      for (const runId of triggeredRunIds) {
        await waitForRun(ctx, runId, "completed", 20_000, `workflow run ${runId}`);
      }

      const spoofRow = ctx.db.get<{ scheduleId: string | null; triggerType: string }>(
        sql`SELECT "scheduleId", "triggerType" FROM workflow_runs WHERE id = ${spoofed.runId}`,
      );
      expect(
        spoofRow?.scheduleId === null,
        `spoofed non-schedule trigger must not store scheduleId: ${JSON.stringify(spoofRow)}`,
      );

      const wfRunsA = await ctx.api(
        "GET",
        `/api/workflows/${workflowId}/runs?scheduleId=${encodeURIComponent(wfSchedA)}`,
      );
      expectStatus(wfRunsA, [200], "list workflow runs for schedule A");
      const wfRunsAPage = asRecord(asRecord(wfRunsA.json).page);
      const wfRunsARows = asRecords(wfRunsA.json, "runs");
      expect(
        wfRunsAPage.total === 2 &&
          wfRunsAPage.hasMore === false &&
          wfRunsARows.length === 2 &&
          wfRunsARows.every((run) => run.scheduleId === wfSchedA && run.id !== spoofed.runId),
        `workflow schedule A filter must return only its 2 runs: ${wfRunsA.text.slice(0, 400)}`,
      );

      // Pagination on GET /api/workflows/{id}/runs?scheduleId=...
      const wfPage1 = await ctx.api(
        "GET",
        `/api/workflows/${workflowId}/runs?scheduleId=${encodeURIComponent(wfSchedA)}&limit=1&offset=0`,
      );
      const wfPage2 = await ctx.api(
        "GET",
        `/api/workflows/${workflowId}/runs?scheduleId=${encodeURIComponent(wfSchedA)}&limit=1&offset=1`,
      );
      expectStatus(wfPage1, [200], "workflow runs page 1");
      expectStatus(wfPage2, [200], "workflow runs page 2");
      const wp1Page = asRecord(asRecord(wfPage1.json).page);
      const wp2Page = asRecord(asRecord(wfPage2.json).page);
      const wp1Rows = asRecords(wfPage1.json, "runs");
      const wp2Rows = asRecords(wfPage2.json, "runs");
      expect(
        wp1Page.total === 2 &&
          wp1Page.hasMore === true &&
          wp1Page.nextOffset === 1 &&
          wp2Page.total === 2 &&
          wp2Page.hasMore === false &&
          wp1Rows.length === 1 &&
          wp2Rows.length === 1 &&
          wp1Rows[0]?.id !== wp2Rows[0]?.id,
        "workflow runs scheduleId pagination preserves totals, hasMore, and distinct pages",
      );

      const wfRunsB = await ctx.api(
        "GET",
        `/api/workflows/${workflowId}/runs?scheduleId=${encodeURIComponent(wfSchedB)}`,
      );
      expectStatus(wfRunsB, [200], "list workflow runs for schedule B");
      expect(
        asRecord(asRecord(wfRunsB.json).page).total === 1 &&
          asRecords(wfRunsB.json, "runs").every((run) => run.scheduleId === wfSchedB),
        "workflow schedule B filter returns only its 1 run",
      );

      const wfRunsNone = await ctx.api(
        "GET",
        `/api/workflows/${workflowId}/runs?scheduleId=${encodeURIComponent(`nonexistent-${ctx.nonce}`)}`,
      );
      expectStatus(wfRunsNone, [200], "list workflow runs for unknown schedule");
      expect(
        asRecord(asRecord(wfRunsNone.json).page).total === 0 &&
          asRecord(asRecord(wfRunsNone.json).page).hasMore === false &&
          asRecords(wfRunsNone.json, "runs").length === 0,
        "unknown scheduleId returns empty workflow runs",
      );

      // ── 3. Implicit schedule-triggered workflow subscriber ──
      const implicitSchedResp = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `e2e-implicit-sched-${ctx.nonce}`,
          cronExpression: YEARLY,
          taskTemplate: "fallback task",
        },
      });
      expectStatus(implicitSchedResp, [201], "create implicit subscriber schedule");
      const implicitSchedId = asString(asRecord(implicitSchedResp.json).id, "implicit schedule id");
      schedules.push(implicitSchedId);

      const implicitWfId = await createWorkflow(
        ctx,
        "sched-runs-implicit-wf",
        {
          nodes: [{ id: "tick", type: "script", config: { runtime: "bash", script: "echo ok" } }],
        },
        { triggers: [{ type: "schedule", scheduleId: implicitSchedId }] },
        workerId,
      );
      workflows.push(implicitWfId);

      // GET /api/workflows?scheduleId=... discovers implicitly bound workflows.
      const boundWorkflowsResp = await ctx.api(
        "GET",
        `/api/workflows?scheduleId=${encodeURIComponent(implicitSchedId)}`,
      );
      expectStatus(boundWorkflowsResp, [200], "list workflows bound to implicit schedule");
      expect(
        Array.isArray(boundWorkflowsResp.json) &&
          boundWorkflowsResp.json.length === 1 &&
          asRecord(boundWorkflowsResp.json[0]).id === implicitWfId,
        `expected GET /api/workflows?scheduleId to return ${implicitWfId}, got ${boundWorkflowsResp.text.slice(0, 300)}`,
      );

      const implicitRan = await ctx.api("POST", `/api/schedules/${implicitSchedId}/run`);
      expectStatus(implicitRan, [200], "run implicit schedule now");

      let implicitFiltered: Record<string, unknown>[] = [];
      const foundImplicit = await pollUntil(async () => {
        const res = await ctx.api(
          "GET",
          `/api/workflows/${implicitWfId}/runs?scheduleId=${encodeURIComponent(implicitSchedId)}`,
        );
        expectStatus(res, [200], "list implicit subscriber runs by scheduleId");
        implicitFiltered = asRecords(res.json, "runs");
        return implicitFiltered.length === 1;
      }, 20_000);
      expect(
        foundImplicit && implicitFiltered[0]?.scheduleId === implicitSchedId,
        "implicit schedule-triggered workflow run persists and filters by scheduleId",
      );

      // ── 4. Preflight setup failures keep distinct per-schedule failed run history ──
      const preflightWfId = await createWorkflow(
        ctx,
        "sched-runs-preflight-wf",
        {
          nodes: [{ id: "tick", type: "script", config: { runtime: "bash", script: "echo ok" } }],
        },
        { requiredParams: ["REPO_URL"] },
        workerId,
      );
      workflows.push(preflightWfId);

      const pfSchedAResp = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `e2e-pf-sched-a-${ctx.nonce}`,
          cronExpression: YEARLY,
          targetType: "workflow",
          workflowId: preflightWfId,
        },
      });
      expectStatus(pfSchedAResp, [201], "create preflight schedule A");
      const pfSchedA = asString(asRecord(pfSchedAResp.json).id, "preflight schedule A id");
      schedules.push(pfSchedA);

      const pfSchedBResp = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `e2e-pf-sched-b-${ctx.nonce}`,
          cronExpression: YEARLY,
          targetType: "workflow",
          workflowId: preflightWfId,
        },
      });
      expectStatus(pfSchedBResp, [201], "create preflight schedule B");
      const pfSchedB = asString(asRecord(pfSchedBResp.json).id, "preflight schedule B id");
      schedules.push(pfSchedB);

      const pfRunA = await ctx.api("POST", `/api/schedules/${pfSchedA}/run`);
      expectStatus(pfRunA, [500], "preflight failure on schedule A");
      expect(
        String(asRecord(pfRunA.json).error).includes("needs_setup:"),
        `expected needs_setup error on schedule A, got ${pfRunA.text.slice(0, 300)}`,
      );

      const pfRunB = await ctx.api("POST", `/api/schedules/${pfSchedB}/run`);
      expectStatus(pfRunB, [500], "preflight failure on schedule B");
      expect(
        String(asRecord(pfRunB.json).error).includes("needs_setup:"),
        `expected needs_setup error on schedule B, got ${pfRunB.text.slice(0, 300)}`,
      );

      // Firing schedule B a second time on the same UTC day reuses schedule B's failure row.
      const pfRunBRepeat = await ctx.api("POST", `/api/schedules/${pfSchedB}/run`);
      expectStatus(pfRunBRepeat, [500], "repeat preflight failure on schedule B");

      const pfRunsA = await ctx.api(
        "GET",
        `/api/workflows/${preflightWfId}/runs?scheduleId=${encodeURIComponent(pfSchedA)}`,
      );
      const pfRunsB = await ctx.api(
        "GET",
        `/api/workflows/${preflightWfId}/runs?scheduleId=${encodeURIComponent(pfSchedB)}`,
      );
      const pfRunsAll = await ctx.api("GET", `/api/workflows/${preflightWfId}/runs`);
      expectStatus(pfRunsA, [200], "list preflight runs for schedule A");
      expectStatus(pfRunsB, [200], "list preflight runs for schedule B");
      expectStatus(pfRunsAll, [200], "list all preflight runs");

      const pfARows = asRecords(pfRunsA.json, "runs");
      const pfBRows = asRecords(pfRunsB.json, "runs");
      const pfAllPage = asRecord(asRecord(pfRunsAll.json).page);
      expect(
        pfARows.length === 1 &&
          pfBRows.length === 1 &&
          pfARows[0]?.status === "failed" &&
          pfBRows[0]?.status === "failed" &&
          pfARows[0]?.scheduleId === pfSchedA &&
          pfBRows[0]?.scheduleId === pfSchedB &&
          pfARows[0]?.id !== pfBRows[0]?.id &&
          pfAllPage.total === 2,
        `schedules A and B must keep distinct same-day preflight failure rows: A=${pfRunsA.text.slice(0, 200)} B=${pfRunsB.text.slice(0, 200)}`,
      );

      // ── 5. Agent-task schedule control: GET /api/tasks?scheduleId=... ──
      const taskSchedResp = await ctx.api("POST", "/api/schedules", {
        body: {
          name: `e2e-task-sched-${ctx.nonce}`,
          cronExpression: YEARLY,
          taskTemplate: `scheduled task ${ctx.nonce}`,
          targetAgentId: workerId,
        },
      });
      expectStatus(taskSchedResp, [201], "create agent-task schedule");
      const taskSchedId = asString(asRecord(taskSchedResp.json).id, "agent-task schedule id");
      schedules.push(taskSchedId);

      const taskRan = await ctx.api("POST", `/api/schedules/${taskSchedId}/run`);
      expectStatus(taskRan, [200], "run agent-task schedule");
      const taskList = await ctx.api(
        "GET",
        `/api/tasks?scheduleId=${encodeURIComponent(taskSchedId)}`,
      );
      expectStatus(taskList, [200], "list tasks by scheduleId");
      const taskRows = asRecords(taskList.json, "tasks");
      expect(
        taskRows.length === 1 && taskRows[0]?.scheduleId === taskSchedId,
        "GET /api/tasks?scheduleId returns the scheduled task",
      );
    } finally {
      for (const id of schedules) {
        await ctx.api("DELETE", `/api/schedules/${id}`);
      }
      for (const id of workflows) {
        await deleteWorkflowQuietly(ctx, id);
      }
      await retireAgent(ctx, leadId);
    }
  },
};
