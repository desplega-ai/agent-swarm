import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { createUser, grantFixtureAdmin, registerLead } from "./core-helpers";
import { upsertScript } from "./script-helpers";
import { callToolOk, createWorkflow, expectRunStatus, registerWorker } from "./workflow-helpers";

// No package dependencies. The fork must still remember who created it, even after restart.
export const assetForkCaller: Scenario = {
  name: "asset-fork-caller",
  order: 174.96,
  async run(parent) {
    const fixture = await parent.startFixtureSut("base-db", {
      ...parent.llm.env,
      RBAC_ENABLED: "true",
      SCHEDULER_INTERVAL_MS: "250",
    });
    try {
      const ctx = { ...parent, ...fixture };
      const { api, db } = ctx;
      const lead = await registerLead(ctx, "fork-caller");
      const user = await createUser(ctx, "fork-caller");
      await grantFixtureAdmin(ctx, user);
      const minted = await api("POST", `/api/users/${user}/mcp-tokens`, { body: {} });
      expectStatus(minted, [200], "create a local user session");
      const apiKey = asString(asRecord(minted.json).plaintext, "fixture user session");
      const scriptName = `fork-actor-${ctx.nonce}`;
      await upsertScript(ctx, lead, {
        name: scriptName,
        scope: "global",
        description: "Return a constant without contacting a provider",
        intent: "Verify local script attribution",
        source: "export default async function run() { return 42; }",
      });
      // The disabled original's binding leaves this schedule on its standalone task.
      const bound = await api("POST", "/api/schedules", {
        agentId: lead,
        body: {
          name: `bound-${ctx.nonce}`,
          cronExpression: "0 1 1 1 *",
          taskTemplate: `bound fallback ${ctx.nonce}`,
        },
      });
      expectStatus(bound, [201], "create a schedule with an implicit workflow binding");
      const boundId = asString(asRecord(bound.json).id, "bound schedule ID");
      const workflow = await createWorkflow(
        ctx,
        "original",
        {
          nodes: [{ id: "test", type: "swarm-script", config: { scriptName, scope: "global" } }],
        },
        { enabled: false, triggers: [{ type: "schedule", scheduleId: boundId }] },
        lead,
      );
      const schedule = await api("POST", "/api/schedules", {
        agentId: lead,
        body: {
          name: `original-${ctx.nonce}`,
          targetType: "script",
          scriptName,
          enabled: false,
          cronExpression: "0 1 1 1 *",
        },
      });
      expectStatus(schedule, [201], "create original schedule");
      const fork = async (kind: "workflow" | "schedule", id: string) => {
        const response = await api("POST", `/api/assets/${kind}/${id}/fork`, {
          apiKey,
          body: { name: `local-${kind}-${ctx.nonce}` },
        });
        expectStatus(response, [201], `fork ${kind} as a person`);
        const copy = asRecord(response.json);
        expect(
          Array.isArray(copy.dependencies) && copy.dependencies.length === 0,
          "unexpected package target",
        );
        const copyId = asString(copy.id, "copy ID");
        expectStatus(
          await api("PUT", `/api/${kind}s/${copyId}`, { apiKey, body: { enabled: true } }),
          [200],
          `enable local ${kind}`,
        );
        return copyId;
      };
      expectStatus(
        await api("POST", `/api/assets/workflow/${workflow}/fork`, {
          body: { name: `no-caller-${ctx.nonce}` },
        }),
        [403],
        "refuse an automation copy without a verified caller",
      );
      // The same viewer may copy directly, but a worker's page cannot use the viewer's grants.
      const owner = await registerWorker(ctx, "fork-page-author");
      const workerAuth = await api("POST", `/api/agents/${owner}/token`, { body: {} });
      expectStatus(workerAuth, [200], "mint a worker-bound session");
      const workerKey = asString(asRecord(workerAuth.json).plaintext, "worker session");
      const page = await api("POST", "/api/pages", {
        agentId: owner,
        body: {
          slug: `fork-page-${ctx.nonce}`,
          title: "Caller check",
          contentType: "text/html",
          authMode: "authed",
          body: "<p>Local</p>",
        },
      });
      expectStatus(page, [201], "create a worker page");
      const pageId = asString(asRecord(page.json).id, "page id");
      const launch = await api("POST", `/api/pages/${pageId}/launch`, { apiKey });
      expectStatus(launch, [204], "open the page as the fixture admin");
      const cookie = launch.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      const pageCopy = await api("POST", `/@swarm/api/assets/workflow/${workflow}/fork`, {
        apiKey: null,
        headers: { Cookie: cookie, "X-Swarm-Page-Id": pageId },
        body: { name: `page-copy-${ctx.nonce}` },
      });
      expectStatus(pageCopy, [403], "deny the worker page access to the viewer's workflow grant");
      const originalId = asString(asRecord(schedule.json).id, "schedule ID");
      const scheduleCopy = await fork("schedule", originalId);
      const workflowCopy = await fork("workflow", workflow);
      await fixture.restart();
      // The enabled copy keeps the binding, but only its own timer or creator may start it.
      const boundRun = await api("POST", `/api/schedules/${boundId}/run`, { agentId: lead });
      expectStatus(boundRun, [200], "run the original schedule after its binding was copied");
      const boundResult = asRecord(boundRun.json);
      expect(
        !boundResult.workflowRunIds &&
          String(asRecord(boundResult.task).task).includes(`bound fallback ${ctx.nonce}`),
        `copied binding replaced the standalone task: ${boundRun.text.slice(0, 300)}`,
      );
      const checkUserRuns = (total: number) => {
        const runs = db.query<{ revokedAt: string | null }>(
          sql`SELECT "revokedAt" FROM user_tokens WHERE "userId"=${user} AND "expiresAt" IS NOT NULL AND label='script-run'`,
        );
        expect(
          runs.length === total && runs.every((row) => row.revokedAt !== null),
          `expected ${total} completed script runs as the person who made the copies`,
        );
      };
      checkUserRuns(0);
      const leadCopy = await api("POST", `/api/assets/workflow/${workflow}/fork`, {
        agentId: lead,
        body: { name: `lead-copy-${ctx.nonce}` },
      });
      expectStatus(leadCopy, [201], "copy a workflow as a Lead");
      const leadPath = `/api/workflows/${asString(asRecord(leadCopy.json).id, "Lead copy ID")}`;
      expectStatus(
        await api("PUT", leadPath, { agentId: lead, body: { enabled: true } }),
        [200],
        "enable the Lead's copy",
      );
      expectStatus(
        await api("POST", `${leadPath}/trigger`, { apiKey: workerKey, body: {} }),
        [403],
        "a worker cannot trigger a Lead's fork",
      );
      const schedulePath = `/api/schedules/${scheduleCopy}`;
      const workflowPath = `/api/workflows/${workflowCopy}`;
      const admin = await createUser(ctx, "other-admin");
      await grantFixtureAdmin(ctx, admin);
      const second = await api("POST", `/api/users/${admin}/mcp-tokens`, { body: {} });
      expectStatus(second, [200], "create another user session");
      const other = asString(asRecord(second.json).plaintext, "second user session");
      for (const [label, auth] of [
        ["worker", { apiKey: workerKey }],
        ["other admin", { apiKey: other }],
        ["operator", {}],
      ] as const) {
        expectStatus(
          await api("POST", `${workflowPath}/trigger`, { ...auth, body: {} }),
          [403],
          `refuse a ${label} trigger of a user's fork`,
        );
      }
      for (const auth of [{ apiKey: other }, { agentId: lead }, {}]) {
        expectStatus(
          await api("POST", `${schedulePath}/run`, auth),
          [403],
          "refuse another caller's schedule run",
        );
        expectStatus(
          await api("PUT", schedulePath, { ...auth, body: { scriptArgs: { value: "changed" } } }),
          [403],
          "refuse another caller's schedule edit",
        );
        expectStatus(
          await api("PUT", workflowPath, { ...auth, body: { name: `foreign-${ctx.nonce}` } }),
          [403],
          "refuse another caller's workflow edit",
        );
      }
      const node = { config: { scriptName, scope: "global", args: { changed: true } } };
      for (const [method, path, body] of [
        ["PATCH", workflowPath, { update: [{ nodeId: "test", node }] }],
        ["PATCH", `${workflowPath}/nodes/test`, node],
        ["PATCH", `/api/assets/workflow/${workflowCopy}/key`, { key: "shared/foreign/" }],
        ["PATCH", `/api/assets/schedule/${scheduleCopy}/key`, { key: "shared/foreign/" }],
        ["DELETE", workflowPath, undefined],
        ["DELETE", schedulePath, undefined],
      ] as const) {
        const denied = await api(method, path, { apiKey: other, body });
        expectStatus(denied, [403], `protect ${method} ${path}`);
        expect(
          denied.text.includes("authenticated creator"),
          `missing creator check on ${path} ${denied.text.slice(0, 200)}`,
        );
      }
      for (const [agentId, options] of [
        [owner, { apiKey: workerKey }],
        [lead, {}],
      ] as const) {
        const conn = await ctx.connectMcp(agentId, options);
        try {
          for (const [tool, args] of [
            ["trigger-workflow", { id: workflowCopy }],
            ["run-schedule-now", { scheduleId: scheduleCopy }],
            ["patch-schedule", { scheduleId: scheduleCopy, description: "unauthorized" }],
            ["update-workflow", { id: workflowCopy, name: `foreign-${ctx.nonce}` }],
            ["delete-workflow", { id: workflowCopy }],
            ["delete-schedule", { scheduleId: scheduleCopy }],
          ] as const) {
            const result = await conn.callTool(tool, args);
            expect(
              result.isError === true &&
                (/authenticated creator/.test(JSON.stringify(result.content)) ||
                  (agentId === owner &&
                    /worker_write_restricted|runs as the agent that created it|requires a lead/i.test(
                      JSON.stringify(result.content),
                    ))),
              `${tool} did not refuse the foreign caller with the expected reason: ${JSON.stringify(result.content).slice(0, 250)}`,
            );
          }
        } finally {
          await conn.close();
        }
      }
      checkUserRuns(0);
      expect(
        !db.get(sql`SELECT id FROM workflow_runs WHERE "workflowId"=${workflowCopy}`),
        "a refused trigger created a run",
      );
      expectStatus(
        await api("POST", `${schedulePath}/run`, { apiKey }),
        [200],
        "run the schedule as its creator",
      );
      checkUserRuns(1);
      const response = await api("POST", `${workflowPath}/trigger`, { apiKey, body: {} });
      expectStatus(response, [201], "run the workflow as its creator");
      const runId = asString(asRecord(response.json).runId, "workflow run");
      await expectRunStatus(ctx, runId, "completed");
      checkUserRuns(2);
      const record = db.get<{ principal: string }>(
        sql`SELECT principal FROM workflow_runs WHERE id=${runId}`,
      );
      expect(record?.principal, "missing pinned caller");
      const pinned = asRecord(JSON.parse(record.principal));
      expect(pinned.ok !== true, "the previous release could treat the new caller as an operator");
      expect(
        pinned.kind === "fork" && pinned.userId === user,
        "workflow lost its verified creator",
      );
      const conn = await ctx.connectMcp(lead);
      try {
        for (const action of ["cancel", "retry"]) {
          const denied = await api("POST", `/api/workflow-runs/${runId}/${action}`, {
            apiKey: other,
            body: {},
          });
          expectStatus(denied, [403], `refuse another admin's ${action}`);
          const result = await conn.callTool(`${action}-workflow-run`, { runId });
          expect(
            result.isError === true &&
              JSON.stringify(result.content).includes("authenticated creator"),
            "missing creator check on " +
              action +
              " " +
              JSON.stringify(result.content).slice(0, 200),
          );
        }
        const leadSchedule = await api("POST", `/api/assets/schedule/${originalId}/fork`, {
          agentId: lead,
          body: { name: `lead-schedule-${ctx.nonce}` },
        });
        expectStatus(leadSchedule, [201], "copy a schedule as a Lead");
        const scheduleId = asString(asRecord(leadSchedule.json).id, "Lead schedule copy");
        await callToolOk(conn, "patch-schedule", { scheduleId, enabled: true });
        await callToolOk(conn, "run-schedule-now", { scheduleId });
        await callToolOk(conn, "delete-schedule", { scheduleId });
      } finally {
        await conn.close();
      }
      // Deleting a timer copy removes its fork record. Its open run keeps one pinned creator.
      const held = await createWorkflow(
        ctx,
        "held",
        {
          nodes: [{ id: "hold", type: "agent-task", config: { template: "Hold", agentId: owner } }],
        },
        {},
        lead,
      );
      const timer = await api("POST", "/api/schedules", {
        agentId: lead,
        body: {
          name: `held-${ctx.nonce}`,
          targetType: "workflow",
          workflowId: held,
          enabled: false,
          cronExpression: "0 1 1 1 *",
        },
      });
      expectStatus(timer, [201], "create a workflow timer");
      const timerCopy = await api(
        "POST",
        `/api/assets/schedule/${asString(asRecord(timer.json).id, "timer ID")}/fork`,
        { agentId: lead, body: { name: `held-copy-${ctx.nonce}` } },
      );
      expectStatus(timerCopy, [201], "copy the workflow timer as a Lead");
      const timerPath = `/api/schedules/${asString(asRecord(timerCopy.json).id, "timer copy ID")}`;
      expectStatus(
        await api("PUT", timerPath, { agentId: lead, body: { enabled: true } }),
        [200],
        "enable the timer copy",
      );
      const fired = await api("POST", `${timerPath}/run`, { agentId: lead });
      expectStatus(fired, [200], "start the timer copy as its creator");
      const heldRun = asString(
        (asRecord(fired.json).workflowRunIds as unknown[] | undefined)?.[0],
        "timer copy run",
      );
      await expectRunStatus(ctx, heldRun, "waiting");
      expectStatus(
        await api("DELETE", timerPath, { agentId: lead }),
        [200],
        "delete the timer copy",
      );
      for (const auth of [{ apiKey: other }, { agentId: owner }, {}]) {
        const denied = await api("POST", `/api/workflow-runs/${heldRun}/cancel`, {
          ...auth,
          body: {},
        });
        expectStatus(
          denied,
          [403],
          "refuse another caller's cancel after the timer copy is deleted",
        );
        expect(
          denied.text.includes("authenticated creator"),
          `missing creator check on the orphaned run ${denied.text.slice(0, 200)}`,
        );
      }
      // Only a cancel can use the creator stored on the run. A retry still needs the fork record.
      const retried = await api("POST", `/api/workflow-runs/${heldRun}/retry`, {
        agentId: lead,
        body: {},
      });
      expectStatus(retried, [400], "refuse the creator's retry after the timer copy is deleted");
      expect(
        retried.text.includes("record no longer exists"),
        `retry did not stop at the deleted fork record ${retried.text.slice(0, 200)}`,
      );
      expectStatus(
        await api("POST", `/api/workflow-runs/${heldRun}/cancel`, { agentId: lead, body: {} }),
        [200],
        "cancel as the creator after the timer copy is deleted",
      );
      await expectRunStatus(ctx, heldRun, "cancelled");
      // A repeated cancel is valid. MCP checks the same stored creator.
      const leadMcp = await ctx.connectMcp(lead);
      try {
        await callToolOk(leadMcp, "cancel-workflow-run", { runId: heldRun });
      } finally {
        await leadMcp.close();
      }
      checkUserRuns(2);
      const due = new Date(Date.now() + 3000).toISOString();
      const readSchedule = async () => asRecord((await api("GET", schedulePath)).json);
      const before = await readSchedule();
      expectStatus(
        await api("PUT", schedulePath, { apiKey, body: { nextRunAt: due } }),
        [200],
        "set a deadline as the authenticated creator",
      );
      expectStatus(
        await api("PATCH", `/api/users/${user}`, { body: { status: "suspended" } }),
        [200],
        "suspend the creator of both copies",
      );
      // A timer must report the paused caller even if nobody requests a manual run.
      expect(
        await pollUntil(
          async () => /caller|creator/i.test(String((await readSchedule()).lastErrorMessage)),
          15000,
          200,
        ),
        "the scheduler did not record the suspended caller",
      );
      const paused = await readSchedule();
      expect(
        paused.enabled === true &&
          paused.nextRunAt === due &&
          paused.consecutiveErrors === before.consecutiveErrors &&
          paused.lastRunAt === before.lastRunAt,
        "caller review consumed a scheduled occurrence or counted an execution failure",
      );
      const blocked = await api("POST", `${schedulePath}/run`, { apiKey: other });
      expectStatus(blocked, [403], "refuse a different admin during suspension");

      expect(
        (await readSchedule()).lastErrorAt === paused.lastErrorAt,
        "a repeated refusal rewrote the caller diagnostic",
      );
      checkUserRuns(2);
      expectStatus(
        await api("PATCH", `/api/users/${user}`, { body: { status: "active" } }),
        [200],
        "restore the creator",
      );
      expect(
        await pollUntil(
          async () => {
            const resumed = await readSchedule();
            return (
              resumed.nextRunAt !== due &&
              resumed.lastRunAt !== paused.lastRunAt &&
              !resumed.lastErrorMessage &&
              !resumed.dependencyError
            );
          },
          20_000,
          200,
        ),
        "the preserved occurrence did not resume and clear its caller diagnostic",
      );
      checkUserRuns(3);
      expectStatus(
        await api("PATCH", `/api/users/${user}`, { body: { status: "suspended" } }),
        [200],
        "suspend the creator before cleanup",
      );
      for (const path of [workflowPath, schedulePath]) {
        expectStatus(
          await api("PUT", path, {
            apiKey: other,
            body: { enabled: false, description: "changed" },
          }),
          [403],
          "refuse a mixed edit of an orphan",
        );
        expectStatus(
          await api("PUT", path, { apiKey: other, body: { enabled: false } }),
          [200],
          `disable an orphan as a manager at ${path}`,
        );
        expect(
          asRecord((await api("GET", path)).json).enabled === false,
          `manager did not disable ${path}`,
        );
        expectStatus(
          await api("PUT", path, { apiKey: other, body: { enabled: true } }),
          [403],
          "refuse to enable an orphan",
        );
        expectStatus(
          await api("DELETE", path, { apiKey: other }),
          path === workflowPath ? [204] : [200],
          "delete an orphan as a manager",
        );
      }
      await fixture.restart({
        offline: [
          sql`UPDATE scheduled_tasks SET "createdByAgentId"=${crypto.randomUUID()}, enabled=TRUE WHERE id=${originalId}`,
        ],
      });
      const missing = await api("POST", `/api/schedules/${originalId}/run`, { agentId: lead });
      expectStatus(missing, [500], "refuse execution after an ordinary schedule loses its creator");
      expect(
        missing.text.includes("no verified worker caller"),
        `missing worker diagnostic ${missing.text.slice(0, 200)}`,
      );
    } finally {
      await fixture.stop();
    }
  },
};
