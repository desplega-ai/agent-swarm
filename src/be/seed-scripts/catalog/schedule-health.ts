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

function toStats(row: any): RunStats {
  return {
    total: Number(row.total) || 0,
    failed: Number(row.failed) || 0,
    completed: Number(row.completed) || 0,
  };
}

// The scheduler writes this prefix into `script_runs.source` for every
// schedule-driven script run (`executeScheduleScript` in src/scheduler/scheduler.ts).
// A manual run of the same script carries its own source, so the prefix keeps
// manual runs out of a script schedule's count.
const SCHEDULED_SOURCE_PREFIX = "// Scheduled run of ";
const KEYS_PER_QUERY = 200;

type DialectSql = string | { sqlite: string; postgres: string };

/**
 * Run stats per key, one row per key. The keys come in as a UNION of
 * parameters LEFT JOINed to the runs, so a key with no runs still returns a
 * zero row. Fewer rows than keys means the db_query row cap
 * (DB_QUERY_HTTP_MAX_ROWS) cut the result, which would report real schedules
 * as never run, so that throws. Parameters appear in the text in numeric
 * order: the keys, then the window start.
 */
async function statsByKey(
  ctx: any,
  keys: string[],
  since: string,
  build: (keyTable: string, sinceParam: string) => DialectSql,
): Promise<Map<string, RunStats>> {
  const stats = new Map<string, RunStats>();
  const unique = [...new Set(keys)];
  for (let offset = 0; offset < unique.length; offset += KEYS_PER_QUERY) {
    const chunk = unique.slice(offset, offset + KEYS_PER_QUERY);
    const keyTable = chunk
      .map((_, i) => `SELECT CAST($${i + 1} AS TEXT) AS k`)
      .join(" UNION ALL ");
    // ctx.db.query picks the dialect and throws when db_query fails (a 408
    // timeout, a 429, a 400), so a failed query never reads as zero runs.
    const rows: any[] = await ctx.db.query(build(keyTable, `$${chunk.length + 1}`), [
      ...chunk,
      since,
    ]);
    if (rows.length < chunk.length) {
      throw new Error(
        `schedule-health: incomplete report: db_query returned ${rows.length} of ${chunk.length} rows (row cap DB_QUERY_HTTP_MAX_ROWS)`,
      );
    }
    for (const row of rows) stats.set(String(row.k), toStats(row));
  }
  return stats;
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
  // count agent_tasks by scheduleId. Script schedules count the scheduler's
  // script_runs rows by scriptName.
  const isScript = (s: any) => s.targetType === "script" && Boolean(s.scriptName);
  const bySchedule = await statsByKey(
    ctx,
    schedules.filter((s: any) => !isScript(s)).map((s: any) => String(s.id)),
    since,
    (keys, sinceParam) => `SELECT k.k AS k, count(t.id) AS total,
              sum(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed,
              sum(CASE WHEN t.status = 'completed' THEN 1 ELSE 0 END) AS completed
         FROM (${keys}) k
         LEFT JOIN agent_tasks t ON t."scheduleId" = k.k AND t."createdAt" >= ${sinceParam}
        GROUP BY k.k`,
  );
  // script_runs.startedAt is text with mixed formats in both engines, so it is
  // normalized before the comparison. The run's source text lives in
  // script_run_sources (by sourceHash); rows not yet backfilled keep it in
  // script_runs.source.
  const scheduled = `substr(COALESCE(s.source, r.source), 1, ${SCHEDULED_SOURCE_PREFIX.length}) = '${SCHEDULED_SOURCE_PREFIX}'`;
  const scriptRunsSql = (keys: string, startedAfter: string) => `SELECT k.k AS k,
              sum(CASE WHEN ${scheduled} THEN 1 ELSE 0 END) AS total,
              sum(CASE WHEN ${scheduled} AND r.status IN ('failed', 'aborted_limit') THEN 1 ELSE 0 END) AS failed,
              sum(CASE WHEN ${scheduled} AND r.status = 'completed' THEN 1 ELSE 0 END) AS completed
         FROM (${keys}) k
         LEFT JOIN script_runs r ON r."scriptName" = k.k AND ${startedAfter}
         LEFT JOIN script_run_sources s ON s.hash = r."sourceHash"
        GROUP BY k.k`;
  const byScript = await statsByKey(
    ctx,
    schedules.filter(isScript).map((s: any) => String(s.scriptName)),
    since,
    (keys, sinceParam) => ({
      sqlite: scriptRunsSql(keys, `datetime(r."startedAt") >= datetime(${sinceParam})`),
      postgres: scriptRunsSql(
        keys,
        `CAST(r."startedAt" AS timestamp) >= CAST(${sinceParam} AS timestamp)`,
      ),
    }),
  );
  const scannedRuns = [...bySchedule.values(), ...byScript.values()].reduce(
    (n, r) => n + r.total,
    0,
  );

  const results = schedules.map((s: any) => {
    const stats =
      (isScript(s) ? byScript.get(String(s.scriptName)) : bySchedule.get(String(s.id))) ??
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
