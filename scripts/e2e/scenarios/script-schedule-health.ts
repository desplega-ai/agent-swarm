import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { getLead, runScript, upsertScript } from "./script-helpers";

const HOUR_MS = 3_600_000;

type Row = { id: unknown; runs: unknown; failed: unknown; completed: unknown; flagged: unknown };

async function createSchedule(
  ctx: ScenarioContext,
  leadId: string,
  body: Record<string, unknown>,
): Promise<string> {
  const response = await ctx.api("POST", "/api/schedules", {
    agentId: leadId,
    body: { intervalMs: HOUR_MS, ...body },
  });
  expectStatus(response, [201], `create schedule ${String(body.name)}`);
  return asString(asRecord(response.json).id, "schedule id");
}

async function runNow(ctx: ScenarioContext, leadId: string, scheduleId: string, times: number) {
  for (let i = 0; i < times; i++) {
    const response = await ctx.api("POST", `/api/schedules/${scheduleId}/run`, { agentId: leadId });
    expectStatus(response, [200], `run schedule ${scheduleId} now`);
  }
}

/**
 * Flow `schedule-health`: the seeded `schedule-health` script counts each schedule's
 * runs from the database. Agent-task schedules count their tasks; script schedules count
 * only the scheduler's script_runs rows, so a manual run of the same script is left out.
 * When the db-query row cap cuts a result, the run fails with an incomplete-report error
 * instead of reporting real schedules as never run.
 */
export const scriptScheduleHealth: Scenario = {
  name: "script-schedule-health",
  order: 498,
  async run(ctx) {
    const leadId = await getLead(ctx);
    const scriptA = `e2e-sh-a-${ctx.nonce}`;
    const scriptB = `e2e-sh-b-${ctx.nonce}`;
    for (const name of [scriptA, scriptB]) {
      await upsertScript(ctx, leadId, {
        name,
        scope: "global",
        source: "export default async function () {\n  return { ok: true };\n}\n",
        description: "schedule-health fixture",
      });
    }

    const worker = await ctx.startAgent({
      name: `e2e-sh-worker-${ctx.nonce}`,
      onTask: ({ taskId }) =>
        worker.handled.length === 0
          ? { status: "failed", output: `failed ${taskId}`, failureReason: "fixture failure" }
          : { status: "completed", output: `done ${taskId}` },
    });
    const taskSchedule = await createSchedule(ctx, leadId, {
      name: `e2e-sh-task-${ctx.nonce}`,
      taskTemplate: `schedule-health fixture ${ctx.nonce}`,
      targetAgentId: worker.agentId,
    });
    const scheduleA = await createSchedule(ctx, leadId, {
      name: `e2e-sh-script-a-${ctx.nonce}`,
      targetType: "script",
      scriptName: scriptA,
    });
    const scheduleB = await createSchedule(ctx, leadId, {
      name: `e2e-sh-script-b-${ctx.nonce}`,
      targetType: "script",
      scriptName: scriptB,
    });
    const schedules = [taskSchedule, scheduleA, scheduleB];

    try {
      await runNow(ctx, leadId, taskSchedule, 3);
      await worker.waitForTasks(3);
      await runNow(ctx, leadId, scheduleA, 2);
      await runNow(ctx, leadId, scheduleB, 1);
      // A manual run of script A: a script_runs row with the same scriptName.
      const manual = await runScript(ctx, leadId, { name: scriptA }, "manual run of script A");
      expect(manual.exitCode === 0, `manual run failed: ${JSON.stringify(manual).slice(0, 300)}`);
      const runsOf = (name: string) =>
        Number(
          ctx.db.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM script_runs WHERE "scriptName" = ${name}`,
          )?.n ?? 0,
        );
      expect(
        await pollUntil(() => runsOf(scriptA) === 3 && runsOf(scriptB) === 1, 15_000),
        `script_runs never held 3 rows for A and 1 for B: A=${runsOf(scriptA)} B=${runsOf(scriptB)}`,
      );
      expect(
        await pollUntil(
          () =>
            Number(
              ctx.db.get<{ n: number }>(
                sql`SELECT count(*) AS n FROM agent_tasks
                     WHERE "scheduleId" = ${taskSchedule} AND status IN ('completed', 'failed')`,
              )?.n ?? 0,
            ) === 3,
          15_000,
        ),
        "the 3 scheduled tasks never finished",
      );

      const run = await runScript(
        ctx,
        leadId,
        { name: "schedule-health", args: { days: 1, publishPage: false } },
        "schedule-health",
      );
      expect(
        run.exitCode === 0 && run.error === undefined,
        `schedule-health failed: ${JSON.stringify(run).slice(0, 500)}`,
      );
      const rows = asRecord(run.result).schedules as Row[];
      const byId = new Map(rows.map((row) => [row.id, row]));
      const expectRow = (id: string, want: Omit<Row, "id">, label: string) => {
        const row = byId.get(id);
        expect(
          row !== undefined &&
            row.runs === want.runs &&
            row.failed === want.failed &&
            row.completed === want.completed &&
            row.flagged === want.flagged,
          `${label}: expected ${JSON.stringify(want)}, got ${JSON.stringify(row)}`,
        );
      };
      expectRow(
        taskSchedule,
        { runs: 3, failed: 1, completed: 2, flagged: true },
        "agent-task schedule",
      );
      // Script A ran 3 times, but only 2 were the schedule's.
      expectRow(
        scheduleA,
        { runs: 2, failed: 0, completed: 2, flagged: false },
        "script schedule A",
      );
      expectRow(
        scheduleB,
        { runs: 1, failed: 0, completed: 1, flagged: false },
        "script schedule B",
      );

      // ── a row cap that cuts the result fails the run, never reports zero runs ──
      await ctx.restartSut({ env: { DB_QUERY_HTTP_MAX_ROWS: "1" } });
      try {
        const capped = await runScript(
          ctx,
          leadId,
          { name: "schedule-health", args: { days: 1, publishPage: false } },
          "schedule-health under a row cap of 1",
        );
        expect(
          capped.exitCode !== 0 &&
            JSON.stringify(capped.runtimeError ?? capped).includes("incomplete report"),
          `capped schedule-health must fail with an incomplete report: ${JSON.stringify(capped).slice(0, 500)}`,
        );
      } finally {
        await ctx.restartSut();
      }
    } finally {
      await worker.stop();
      for (const id of schedules) {
        await ctx.api("DELETE", `/api/schedules/${id}`, { agentId: leadId });
      }
      for (const name of [scriptA, scriptB]) {
        await ctx.api("DELETE", `/api/scripts/${name}?scope=global`, { agentId: leadId });
      }
    }
  },
};
