import { z } from "zod";
import { publishCatalogReportPage } from "./catalog-report";

export const argsSchema = z.object({
  days: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Look back this many days (default 7)"),
  failureThreshold: z
    .number()
    .optional()
    .describe("Flag schedules with failure rate above this (0-1, default 0.2)"),
  publishPage: z.boolean().optional().describe("Publish an authed HTML page (default true)"),
});

type RunStats = { total: number; failed: number; completed: number };

function rowsToObjects(res: any): any[] {
  const p = res?.data ?? res;
  const cols: string[] = p?.columns ?? [];
  return (p?.rows ?? []).map((r: any) =>
    Array.isArray(r) ? Object.fromEntries(cols.map((c, i) => [c, r[i]])) : r,
  );
}

function toStats(row: any): RunStats {
  return {
    total: Number(row.total) || 0,
    failed: Number(row.failed) || 0,
    completed: Number(row.completed) || 0,
  };
}

// db_query runs the engine's own dialect and each response states it (a
// response without the field is SQLite). A statement with no portable form
// carries one text per dialect.
function createQuery(ctx: any) {
  let dialect: "sqlite" | "postgres" | undefined;
  return async (sql: string | { sqlite: string; postgres: string }, params: unknown[]) => {
    if (typeof sql !== "string" && dialect === undefined) {
      const probe: any = await ctx.swarm.db_query({ sql: "SELECT 1 AS one" });
      dialect = (probe?.data ?? probe)?.dialect === "postgres" ? "postgres" : "sqlite";
    }
    const text = typeof sql === "string" ? sql : sql[dialect ?? "sqlite"];
    const res: any = await ctx.swarm.db_query({ sql: text, params });
    dialect = (res?.data ?? res)?.dialect === "postgres" ? "postgres" : "sqlite";
    return res;
  };
}

/** Per-schedule health check: failure rates and flagging unhealthy schedules. */
export default async function scheduleHealth(args: any, ctx: any) {
  const parsed = argsSchema.safeParse(args);
  if (!parsed.success) return { error: "invalid args: " + parsed.error.message };
  const days = parsed.data.days || 7;
  const threshold = parsed.data.failureThreshold ?? 0.2;
  const publishPage = parsed.data.publishPage !== false;
  const since = new Date(Date.now() - days * 86400000).toISOString();

  // Get schedules
  const schedRes: any = await ctx.swarm.schedule_list({});
  const schedPayload = schedRes?.data ?? schedRes;
  const schedules: any[] = schedPayload?.schedules ?? [];

  if (!schedules.length) {
    const result: any = { days, threshold, totalSchedules: 0, flaggedCount: 0, schedules: [], flagged: [] };
    if (publishPage) {
      result.page = await publishCatalogReportPage(
        {
          title: "Schedule Health Audit",
          slug: "schedule-health",
          description: "Per-schedule failure rate audit.",
          generatedAt: new Date().toISOString(),
          lede: "No schedules were returned for the selected window.",
          metrics: [
            ["Schedules", 0],
            ["Flagged", 0],
            ["Days", days],
            ["Threshold", threshold],
          ],
          sections: [
            {
              key: "schedule-health",
              goal: "Keep recurring schedules healthy and visible.",
              findingCount: 0,
              checks: { schedules: 0, flagged: 0 },
              findings: [],
            },
          ],
          appendix: result,
        },
        ctx,
      );
    }
    return result;
  }

  // Count runs in SQL: `task_list` rows carry no scheduleId, so grouping them
  // matched nothing and every schedule reported runs=0. Agent-task schedules
  // count agent_tasks by scheduleId. Script schedules count script_runs by
  // scriptName (script_runs has no schedule column, so manual runs of the same
  // script are included).
  const query = createQuery(ctx);
  const taskRows = rowsToObjects(
    await query(
      `SELECT "scheduleId" AS sid, count(*) AS total,
              sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
              sum(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
         FROM agent_tasks
        WHERE "scheduleId" IS NOT NULL AND "createdAt" >= $1
        GROUP BY "scheduleId"`,
      [since],
    ),
  );
  // script_runs.startedAt is text with mixed formats in both engines, so it is
  // normalized before the comparison.
  const scriptRows = rowsToObjects(
    await query(
      {
        sqlite: `SELECT "scriptName" AS sname, count(*) AS total,
                        sum(CASE WHEN status IN ('failed', 'aborted_limit') THEN 1 ELSE 0 END) AS failed,
                        sum(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
                   FROM script_runs
                  WHERE "scriptName" IS NOT NULL AND datetime("startedAt") >= datetime($1)
                  GROUP BY "scriptName"`,
        postgres: `SELECT "scriptName" AS sname, count(*) AS total,
                          sum(CASE WHEN status IN ('failed', 'aborted_limit') THEN 1 ELSE 0 END) AS failed,
                          sum(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
                     FROM script_runs
                    WHERE "scriptName" IS NOT NULL AND CAST("startedAt" AS timestamp) >= CAST($1 AS timestamp)
                    GROUP BY "scriptName"`,
      },
      [since],
    ),
  );
  const bySchedule = new Map<string, RunStats>();
  for (const r of taskRows) bySchedule.set(String(r.sid), toStats(r));
  const byScript = new Map<string, RunStats>();
  for (const r of scriptRows) byScript.set(String(r.sname), toStats(r));
  const scannedRuns = [...taskRows, ...scriptRows].reduce((n, r) => n + toStats(r).total, 0);

  const results = schedules.map((s: any) => {
    const stats =
      (s.targetType === "script" && s.scriptName ? byScript.get(s.scriptName) : bySchedule.get(s.id)) ??
      { total: 0, failed: 0, completed: 0 };
    const failureRate = stats.total > 0 ? stats.failed / stats.total : 0;
    return {
      id: s.id,
      name: s.name,
      enabled: s.enabled,
      targetAgentId: s.targetAgentId,
      runs: stats.total,
      failed: stats.failed,
      completed: stats.completed,
      failureRate: Math.round(failureRate * 1000) / 1000,
      flagged: stats.total >= 3 && failureRate > threshold,
    };
  });

  const flagged = results.filter((r: any) => r.flagged);

  const result: any = {
    days,
    threshold,
    totalSchedules: schedules.length,
    flaggedCount: flagged.length,
    schedules: results.sort((a: any, b: any) => b.failureRate - a.failureRate),
    flagged,
  };

  if (publishPage) {
    result.page = await publishCatalogReportPage(
      {
        title: "Schedule Health Audit",
        slug: "schedule-health",
        description: "Per-schedule failure rate audit.",
        generatedAt: new Date().toISOString(),
        lede: `Checked ${schedules.length} schedule(s) over ${days} day(s); ${flagged.length} exceeded the configured failure threshold.`,
        metrics: [
          ["Schedules", schedules.length],
          ["Flagged", flagged.length],
          ["Days", days],
          ["Threshold", threshold],
        ],
        sections: [
          {
            key: "schedule-health",
            goal: "Keep recurring schedules healthy and visible.",
            findingCount: flagged.length,
            checks: {
              totalSchedules: schedules.length,
              flaggedSchedules: flagged.length,
              threshold,
              scannedTasks: scannedRuns,
            },
            findings: flagged.map((schedule: any) => ({
              id: `schedule.${schedule.id}`,
              severity: schedule.failureRate >= 0.5 ? "high" : "medium",
              summary: `${schedule.name} failed ${schedule.failed}/${schedule.runs} recent run(s).`,
              action: "Review the latest failed tasks and disable, repair, or retarget this schedule.",
              samples: [schedule],
            })),
          },
        ],
        appendix: result,
      },
      ctx,
    );
  }

  return result;
}
