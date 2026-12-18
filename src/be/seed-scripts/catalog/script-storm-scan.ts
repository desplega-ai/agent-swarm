import type { ScriptContext } from "swarm-sdk";
import { z } from "zod";

// Dialect probe: the SQLite SQL runs unchanged; the Postgres text runs only when db_query reports "postgres".
let __dialect: "sqlite" | "postgres" | null = null;
async function __initDialect(ctx: any): Promise<void> {
  let d: unknown;
  for (let attempt = 0; ; attempt++) {
    let failure: string | null = null;
    try {
      const r: any = await ctx.swarm.db_query({ sql: "SELECT 1 AS one" });
      const p: any = r?.data ?? r;
      if (r?.success === false || p?.success === false) failure = String(p?.message ?? p?.error ?? r?.message ?? "db_query failed");
      else d = p?.dialect;
    } catch (e) {
      failure = String((e as Error)?.message ?? e);
    }
    if (failure === null) break;
    // The probe is one more db_query: retry only the shared concurrency cap.
    if (!/concurren/i.test(failure) || attempt >= 3) throw new Error("db_query dialect probe failed: " + failure);
    await new Promise((ok) => setTimeout(ok, [250, 750, 1500][attempt]));
  }
  if (d !== "sqlite" && d !== "postgres") throw new Error("db_query dialect probe returned an unknown dialect: " + String(d));
  __dialect = d;
}
function __pg(): boolean {
  if (__dialect === null) throw new Error("db_query dialect not initialised");
  return __dialect === "postgres";
}


export const argsSchema = z
  .object({
    days: z.number().optional().describe("Lookback window in days (default 3)."),
    burstPerMinute: z.number().optional().describe("Failures of one script in one minute that count as a burst (default 60)."),
    minTotal: z.number().optional().describe("Failures in the window a bursting script needs to be reported (default 300)."),
  })
  .nullable();

/**
 * Why SQL aggregates only (do not "simplify" this to a row fetch + JS filter): `ctx.swarm.db_query`
 * caps a result at its row limit, so a JS `.filter().length` over a raw fetch of a large window
 * counts a sample, not the window. Every COUNT here stays in SQL.
 */
export default async function (
  args: { days?: number; burstPerMinute?: number; minTotal?: number } | null,
  ctx: ScriptContext,
) {
  await __initDialect(ctx);
  const a = args ?? {};
  const days = Number(a.days ?? 3);
  const burstPerMinute = Number(a.burstPerMinute ?? 60);
  const minTotal = Number(a.minTotal ?? 300);

  // The date-prefix bounds below let mixed timestamp formats use the index.
  const q = async (sql: string): Promise<any[]> => {
    const r: any = await ctx.swarm.db_query({ sql });
    const d = r?.data ?? r;
    // Surface rejected queries instead of treating errors as rows.
    if (!Array.isArray(d?.rows)) {
      throw new Error(`db_query failed: ${d?.error ?? d?.message ?? r?.error ?? r?.message ?? JSON.stringify(r)}`);
    }
    return d.rows;
  };
  const one = async (sql: string): Promise<number> => {
    const r = await q(sql);
    return Number(r?.[0]?.[0] ?? r?.[0]?.count ?? 0);
  };

  const win = (__pg() ? `("startedAt" >= to_char((now() AT TIME ZONE 'UTC') - interval '${days + 1} days', 'YYYY-MM-DD') ` +
    `AND replace(substr("startedAt",1,19),'T',' ') > to_char((now() AT TIME ZONE 'UTC') - interval '${days} days', 'YYYY-MM-DD HH24:MI:SS') AND "workflowRunId" IS NULL)` : `(startedAt >= date('now','-${days + 1} days') AND datetime(startedAt) > datetime('now','-${days} days') AND "workflowRunId" IS NULL)`);
  // Workflow swarm-script node rows are excluded: their args and output live on workflow_run_steps.

  // ---- Controls: the instrument must be able to fire, and only on what we mean.
  const totalRuns = await one(`SELECT COUNT(*) FROM script_runs WHERE ${win}`);
  const totalFailed = await one(
    `SELECT COUNT(*) FROM script_runs WHERE status='failed' AND ${win}`,
  );
  const negControl = await one(
    (__pg() ? `SELECT COUNT(*) FROM script_runs WHERE "scriptName" LIKE 'zzz-storm-scan-negctl-%'` : `SELECT COUNT(*) FROM script_runs WHERE scriptName GLOB 'zzz-storm-scan-negctl-*'`),
  );
  // Shows the row cap: a raw fetch capped at 1000 while the aggregate says more means the cap is
  // live and the counts below are right to stay in SQL.
  const rawProbe = (await q(`SELECT id FROM script_runs WHERE ${win}`)).length;
  const capIsLive = totalRuns > 1000 && rawProbe === 1000;

  const controls = {
    positiveControlOk: totalRuns > 0,
    negativeControlHits: negControl,
    rowCapProbe: { sqlAggregate: totalRuns, rawFetchReturned: rawProbe, capIsLive },
    ok: totalRuns > 0 && negControl === 0,
  };

  // ---- Storms: per script+minute failure bursts, folded per script IN SQL before the LIMIT, so one
  // script's many burst minutes cannot push another qualifying script out of the result.
  const burstRows = await q(
    (__pg() ? `WITH b AS (SELECT "scriptName", substr("startedAt",1,16) AS m, COUNT(*) AS n
       FROM script_runs
      WHERE status='failed' AND ${win} AND "scriptName" IS NOT NULL
      GROUP BY "scriptName", m
     HAVING COUNT(*) >= ${burstPerMinute})
     SELECT "scriptName", MAX(n) AS peak, COUNT(*) AS minutes FROM b
      GROUP BY "scriptName" ORDER BY peak DESC LIMIT 200` : `WITH b AS (SELECT scriptName, substr(startedAt,1,16) m, COUNT(*) n
       FROM script_runs
      WHERE status='failed' AND ${win} AND scriptName IS NOT NULL
      GROUP BY scriptName, m
     HAVING n >= ${burstPerMinute})
     SELECT scriptName, MAX(n) peak, COUNT(*) minutes FROM b
      GROUP BY scriptName ORDER BY peak DESC LIMIT 200`),
  );

  const byScript = new Map<string, { peakPerMinute: number; burstMinutes: number }>();
  for (const r of burstRows) {
    byScript.set(String(r[0] ?? r.scriptName), {
      peakPerMinute: Number(r[1] ?? r.peak),
      burstMinutes: Number(r[2] ?? r.minutes),
    });
  }

  const storms: any[] = [];
  for (const [name, b] of byScript) {
    const esc = name.replace(/'/g, "''");
    const failed = await one(
      (__pg() ? `SELECT COUNT(*) FROM script_runs WHERE "scriptName"='${esc}' AND status='failed' AND ${win}` : `SELECT COUNT(*) FROM script_runs WHERE scriptName='${esc}' AND status='failed' AND ${win}`),
    );
    if (failed < minTotal) continue;
    const completed = await one(
      (__pg() ? `SELECT COUNT(*) FROM script_runs WHERE "scriptName"='${esc}' AND status='completed' AND ${win}` : `SELECT COUNT(*) FROM script_runs WHERE scriptName='${esc}' AND status='completed' AND ${win}`),
    );
    const span = await q(
      (__pg() ? `SELECT MIN("startedAt"), MAX("startedAt") FROM script_runs
        WHERE "scriptName"='${esc}' AND status='failed' AND ${win}` : `SELECT MIN(startedAt), MAX(startedAt) FROM script_runs
        WHERE scriptName='${esc}' AND status='failed' AND ${win}`),
    );
    const err = await q(
      (__pg() ? `SELECT substr(COALESCE(error,''),1,200), COUNT(*) FROM script_runs
        WHERE "scriptName"='${esc}' AND status='failed' AND ${win}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 1` : `SELECT substr(COALESCE(error,''),1,200), COUNT(*) FROM script_runs
        WHERE scriptName='${esc}' AND status='failed' AND ${win}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 1`),
    );
    const callers = await q(
      (__pg() ? `SELECT "agentId", COUNT(*) FROM script_runs
        WHERE "scriptName"='${esc}' AND status='failed' AND ${win}
        GROUP BY "agentId" ORDER BY 2 DESC LIMIT 3` : `SELECT agentId, COUNT(*) FROM script_runs
        WHERE scriptName='${esc}' AND status='failed' AND ${win}
        GROUP BY agentId ORDER BY 2 DESC LIMIT 3`),
    );
    storms.push({
      scriptName: name,
      failed,
      completed,
      shareOfAllScriptFailures: totalFailed ? Math.round((failed / totalFailed) * 1000) / 10 : 0,
      peakPerMinute: b.peakPerMinute,
      burstMinutes: b.burstMinutes,
      firstFailure: span?.[0]?.[0] ?? null,
      // Compare this against the fix time. Older than the fix means an artifact aging out.
      lastFailure: span?.[0]?.[1] ?? null,
      topError: err?.[0]?.[0] ?? null,
      topErrorCount: Number(err?.[0]?.[1] ?? 0),
      callers: callers.map((c: any) => ({ agentId: c[0], failed: Number(c[1]) })),
    });
  }
  storms.sort((x, y) => y.failed - x.failed);

  // ---- Baseline: scripts under a 90% success rate, in SQL so the counts are real.
  const perScript = await q(
    (__pg() ? `SELECT "scriptName",
            COUNT(*) AS runs,
            COUNT(*) FILTER (WHERE status='completed') AS completed,
            COUNT(*) FILTER (WHERE status='failed') AS failed,
            MAX("startedAt") AS latest
       FROM script_runs
      WHERE ${win} AND "scriptName" IS NOT NULL
      GROUP BY "scriptName"
     HAVING COUNT(*) FILTER (WHERE status='failed') > 5
        AND (COUNT(*) FILTER (WHERE status='completed') * 100.0 / COUNT(*)) < 90
      ORDER BY failed DESC LIMIT 20` : `SELECT scriptName,
            COUNT(*) runs,
            SUM(status='completed') completed,
            SUM(status='failed') failed,
            MAX(startedAt) latest
       FROM script_runs
      WHERE ${win} AND scriptName IS NOT NULL
      GROUP BY scriptName
     HAVING failed > 5 AND (completed * 100.0 / runs) < 90
      ORDER BY failed DESC LIMIT 20`),
  );

  return {
    windowDays: days,
    thresholds: { burstPerMinute, minTotal },
    controls,
    totals: { scriptRuns: totalRuns, failed: totalFailed },
    stormCount: storms.length,
    storms,
    howToRead:
      "A STORM is a caller looping a failing script, not a broken script: the calling task usually COMPLETES, so no task-level audit sees it. Read `topError` first: an argsSchema/validation error means the caller passed bad or missing args and retried (pass `args: {}` even when a script takes none). Fix the CALLER. Before acting, compare `lastFailure` with the fix time: earlier means an artifact aging out of the window, leave it; later means the fix did not hold. `subNinetyPercent` also carries benign classes: a gate's own negative-control tests, engine dedup, bad-deploy module resolution, and upstream HTTP 429.",
    subNinetyPercent: perScript.map((r: any) => ({
      scriptName: r[0],
      runs: Number(r[1]),
      completed: Number(r[2]),
      failed: Number(r[3]),
      successRate: Math.round((Number(r[2]) / Number(r[1])) * 1000) / 10,
      latest: r[4],
    })),
  };
}
