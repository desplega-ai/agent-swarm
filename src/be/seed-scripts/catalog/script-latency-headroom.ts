import type { ScriptContext } from "swarm-sdk";
import { z } from "zod";

// Dialect probe: one SELECT 1 per run; the answer picks the SQL text below. Any other value throws.
async function dbDialect(ctx: any): Promise<"sqlite" | "postgres"> {
  for (let attempt = 0; ; attempt++) {
    let failure: string | null = null;
    let d: unknown;
    try {
      const r: any = await ctx.swarm.db_query({ sql: "SELECT 1 AS one" });
      const p: any = r?.data ?? r;
      if (r?.success === false || p?.success === false) failure = String(p?.message ?? p?.error ?? r?.message ?? "db_query failed");
      else d = p?.dialect;
    } catch (e) {
      failure = String((e as Error)?.message ?? e);
    }
    if (failure === null) {
      if (d !== "sqlite" && d !== "postgres") throw new Error("db_query dialect probe returned an unknown dialect: " + String(d));
      return d;
    }
    if (!/concurren/i.test(failure) || attempt >= 3) throw new Error("db_query dialect probe failed: " + failure);
    await new Promise((ok) => setTimeout(ok, [250, 750, 1500][attempt]));
  }
}

export const argsSchema = z.object({
  days: z.number().optional().describe("Lookback window in days (default 14)."),
  ceilingSecs: z.number().optional().describe("The one-off script-run wall clock in seconds (default 30)."),
  warnRatio: z.number().optional().describe("Peak share of ceilingSecs that flags a script (default 0.6)."),
  minRunsSinceChange: z.number().optional().describe("Runs after the last source change needed for a verdict (default 5)."),
  nearWallRatio: z.number().optional().describe("Share of ceilingSecs that counts as near the wall (default 0.83)."),
  timings: z.boolean().optional().describe("Return per-query timings."),
  // Rollup page size (default 1000 = the db_query row cap). Lower it to exercise paging.
  pageSize: z.number().int().min(1).max(1000).optional(),
  // TEST ONLY: stop after this many rollup pages. Truncates the read on purpose so the evidence control must fail.
  maxPages: z.number().int().min(1).max(50).optional(),
});

type Row = (string | number | null)[];
type Regression = Record<string, unknown> & {
  persistence: string;
  fleetAdjustedRatio: number | null;
  mixShift?: ReturnType<typeof mixShiftCheck>;
};
type Era = { n: number; maxSecs: number; avgSecs: number; nearWall: number; changedAt: string };

// Mix-shift guard: a job with a FAST mode and a SLOW mode (e.g. a no-op leg + a fixed 24s wait)
// has a mean that tracks the MIX, not the speed. Disable the fast-only schedule slots and the mean
// rises with no run getting slower.
// Test: give the recent runs the BEFORE era's mode shares. If that counterfactual mean is
// within 1.15x of the before mean, the "regression" is mix alone => persistence "mix-shift".
function mixShiftCheck(before: number[], recent: number[]) {
  const mean = (a: number[]) => (a.length ? a.reduce((p, c) => p + c, 0) / a.length : NaN);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  if (before.length < 3 || recent.length < 3) return { bimodal: false, mixShift: false, reason: "fewer than 3 runs in an era" };
  const all = [...before, ...recent].sort((a, b) => a - b);
  let gap = 0, cut = 0;
  for (let i = 1; i < all.length; i++) {
    const g = all[i]! - all[i - 1]!;
    if (g > gap) { gap = g; cut = (all[i]! + all[i - 1]!) / 2; }
  }
  const max = all[all.length - 1]!;
  if (!(max > 0) || gap < 0.5 * max) return { bimodal: false, mixShift: false, reason: "not bimodal" };
  const fastB = before.filter((x) => x < cut), slowB = before.filter((x) => x >= cut);
  const fastR = recent.filter((x) => x < cut), slowR = recent.filter((x) => x >= cut);
  if (!fastB.length || !slowB.length || !fastR.length || !slowR.length)
    return { bimodal: true, mixShift: false, cutSecs: r2(cut), reason: "a mode is absent from one era (a NEW mode is a real change)" };
  const shareB = slowB.length / before.length;
  const meanB = mean(before);
  const counterfactual = shareB * mean(slowR) + (1 - shareB) * mean(fastR);
  const withinRatio = meanB > 0 ? counterfactual / meanB : NaN;
  return {
    bimodal: true, mixShift: Number.isFinite(withinRatio) && withinRatio < 1.15, cutSecs: r2(cut),
    slowShareBefore: r2(shareB), slowShareRecent: r2(slowR.length / recent.length),
    meanBefore: r2(meanB), meanRecent: r2(mean(recent)), counterfactualRecent: r2(counterfactual),
    withinRatio: r2(withinRatio),
  };
}

export default async function (args: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const days = args?.days ?? 14;
  const ceiling = args?.ceilingSecs ?? 30;
  const warnRatio = args?.warnRatio ?? 0.6;
  const minSince = args?.minRunsSinceChange ?? 5;
  // 0.83 of a 30s budget = 25s. A run at 25s+ is one loaded minute from a timeout.
  const nearWallRatio = args?.nearWallRatio ?? 0.83;
  const wantTimings = args?.timings === true;
  const pageSize = Math.min(1000, Math.max(1, Math.floor(args?.pageSize ?? 1000)));
  const maxPages = args?.maxPages ?? 20;

  // Every window below hangs off ONE pinned instant t0, and every query is bounded by the window
  // (an unbounded scan of script_runs is what times out on a large table).
  // script_runs.startedAt is TEXT (ISO 8601) on both engines. On Postgres finishedAt and
  // scripts.updatedAt are timestamptz; on SQLite every timestamp is TEXT and compared as julianday.
  // Each window keeps a sargable TEXT prefilter on startedAt (the startedAt indexes) plus the exact bound.
  const pg = (await dbDialect(ctx)) === "postgres";
  const ts = (expr: string) => (pg ? `${expr}::timestamptz` : `julianday(${expr})`);
  const t0Ms = Math.floor(Date.now() / 1000) * 1000;
  const t0 = new Date(t0Ms).toISOString().slice(0, 19) + "Z";
  const T0 = ts(`'${t0}'`);
  const minusDays = (d: number) => (pg ? `${T0} - interval '${d} days'` : `(${T0} - ${d})`);
  const dayLow = (d: number) => new Date(t0Ms - d * 86400000).toISOString().slice(0, 10);
  // W() is only applied to script_runs; it excludes workflow swarm-script node rows, whose output lives on the step.
  const W = (a: string, d: number) =>
    `(${a}"startedAt" >= '${dayLow(d + 1)}' AND ${ts(`${a}"startedAt"`)} > ${minusDays(d)} AND ${a}"workflowRunId" IS NULL)`;
  const UPPER = (a: string) => `${ts(`${a}"startedAt"`)} <= ${T0}`;

  // db_query rejects calls over its concurrency cap with `db_query_concurrency_cap`.
  // Stay 2-wide and back off on that error instead of failing the run.
  const LANES = 2;
  const timings: Record<string, number> = {};
  const counts: Record<string, number> = {};
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = async () => {
    if (active >= LANES) await new Promise<void>((res) => waiters.push(res));
    active++;
  };
  const release = () => { active--; const w = waiters.shift(); if (w) w(); };
  const q = async (label: string, sql: string): Promise<Row[]> => {
    await acquire();
    const t = Date.now();
    try {
      for (let attempt = 0; ; attempt++) {
        const res = await ctx.swarm.db_query({ sql });
        const d = (res as { data?: unknown }).data ?? res;
        const rows = (d as { rows?: Row[] }).rows;
        if (Array.isArray(rows)) return rows;
        const error = d as { error?: unknown; message?: string };
        const outer = res as { error?: unknown; message?: string };
        const msg = `${error?.error ?? error?.message ?? outer?.error ?? outer?.message ?? JSON.stringify(res)}`;
        if (attempt < 5 && /429|throttl|too many|concurrency_cap/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
          continue;
        }
        // A rejected query must not look like an empty result.
        throw new Error(`db_query failed: ${msg} [${label}]`);
      }
    } finally {
      timings[label] = (timings[label] ?? 0) + (Date.now() - t);
      counts[label] = (counts[label] ?? 0) + 1;
      release();
    }
  };
  const mapLimit = async <T, U>(items: T[], limit: number, fn: (x: T) => Promise<U>): Promise<U[]> => {
    const out: U[] = new Array(items.length);
    let next = 0;
    const lane = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
    return out;
  };

  const recentDays = Math.min(3, days);
  const SECS = (a: string) =>
    pg
      ? `EXTRACT(EPOCH FROM (${a}"finishedAt"::timestamptz - ${a}"startedAt"::timestamptz))`
      : `((julianday(${a}"finishedAt") - julianday(${a}"startedAt")) * 86400.0)`;
  const secs = SECS("r.");
  // Truncate, never round: TRUNC on Postgres, where a bare cast would round; SQLite's CAST truncates.
  const trunc = (x: string) => (pg ? `CAST(TRUNC(${x}) AS INT)` : `CAST(${x} AS INT)`);
  const durR = trunc(secs);
  const SC = `(${ts('r."startedAt"')} > ${ts('s."changedAt"')})`;
  const BC = `(${ts('r."startedAt"')} <= ${ts('s."changedAt"')})`;
  const REC = `(r."startedAt" >= '${dayLow(recentDays + 1)}' AND ${ts('r."startedAt"')} > ${minusDays(recentDays)})`;
  const changes = `(SELECT name, MAX("updatedAt") "changedAt" FROM scripts GROUP BY name)`;
  const HOUR = pg
    ? `to_char(r."startedAt"::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24')`
    : `strftime('%Y-%m-%dT%H', r."startedAt")`;
  const isoSecs = (x: string) =>
    pg ? `to_char(${x} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')` : `strftime('%Y-%m-%dT%H:%M:%S', ${x})`;

  // ONE pass over the window replaces profile + sinceChange + beforeChange + recentEra + eraSpan
  // (five separate scans, ~2.4s). Era membership is a conditional aggregate, so each map is built
  // from the same rows. LEFT JOIN keeps scripts with no `scripts` row (profile covered those).
  // `finishedAt <= t0` pins the window across pages: a run flipping to 'completed' after t0 cannot enter a later
  // page and push rowsProcessed past page 0's windowRows.
  // The window is materialised once (`win`) and COUNT(*)ed IN THE SAME STATEMENT (column 18), so the
  // evidence control sees one snapshot: a separate COUNT(*) raced runs flipping to 'completed' between
  // the two statements (84648 vs 84650 observed).
  // Column order: 0 name, 1 n, 2 maxSecs, 3 avgSecs, 4 latest | 5-10 since: n max avg nearWall changedAt days
  // | 11-15 before: n max avg nearWall days | 16-17 recent: n avg | 18 windowRows
  const rollupSql = (after: string) => `
    WITH win AS MATERIALIZED (
      SELECT r."scriptName", r."startedAt", r."finishedAt" FROM script_runs r
      WHERE r.status='completed' AND r."scriptName" IS NOT NULL AND r."finishedAt" IS NOT NULL
        AND ${W("r.", days)} AND ${UPPER("r.")}
        AND ${ts('r."finishedAt"')} <= ${T0}${after})
    SELECT r."scriptName", COUNT(*) n, MAX(${durR}) maxSecs, ${trunc(`AVG(${secs})`)} avgSecs, MAX(r."startedAt") latest,
      SUM(CASE WHEN ${SC} THEN 1 ELSE 0 END) sN,
      MAX(CASE WHEN ${SC} THEN ${durR} END) sMax,
      ROUND(AVG(CASE WHEN ${SC} THEN ${secs} END),2) sAvg,
      SUM(CASE WHEN ${SC} AND ${secs} >= ${ceiling} * ${nearWallRatio} THEN 1 ELSE 0 END) sNear,
      ${isoSecs(`MAX(CASE WHEN ${SC} THEN s."changedAt" END)`)} sChanged,
      COUNT(DISTINCT CASE WHEN ${SC} THEN substr(r."startedAt",1,10) END) sDays,
      SUM(CASE WHEN ${BC} THEN 1 ELSE 0 END) bN,
      MAX(CASE WHEN ${BC} THEN ${durR} END) bMax,
      ROUND(AVG(CASE WHEN ${BC} THEN ${secs} END),2) bAvg,
      SUM(CASE WHEN ${BC} AND ${secs} >= ${ceiling} * ${nearWallRatio} THEN 1 ELSE 0 END) bNear,
      COUNT(DISTINCT CASE WHEN ${BC} THEN substr(r."startedAt",1,10) END) bDays,
      SUM(CASE WHEN ${SC} AND ${REC} THEN 1 ELSE 0 END) rN,
      ROUND(AVG(CASE WHEN ${SC} AND ${REC} THEN ${secs} END),2) rAvg,
      (SELECT COUNT(*) FROM win) windowRows
    FROM win r
    LEFT JOIN ${changes} s ON s.name = r."scriptName"
    GROUP BY r."scriptName"
    ORDER BY r."scriptName"
    LIMIT ${pageSize}`;

  // Timeouts: touts + toutsSince in one pass.
  const toutSql = `
    SELECT r."scriptName", COUNT(*) n, MAX(r."startedAt") latest,
      SUM(CASE WHEN ${SC} THEN 1 ELSE 0 END) nSince
    FROM script_runs r
    LEFT JOIN ${changes} s ON s.name = r."scriptName"
    WHERE r.status='failed' AND COALESCE(r.error,'') LIKE '%timeout%'
      AND r."scriptName" IS NOT NULL AND ${W("r.", days)}
    GROUP BY r."scriptName"`;

  // Fleet load: hour-matched fleet slowdown. fleetHour[h] = mean over comparable
  // runs in hour h of (run secs / that script's prior-7d mean). Rows are only re-labelled, never dropped.
  // `exclude` drops one script from both the baseline and the hour mean: a script judged against a
  // fleet hour it dominates would only be compared with itself.
  const fleetSqlFor = (exclude?: string) => {
    const ex = exclude ? ` AND "scriptName" <> '${exclude.replace(/'/g, "''")}'` : "";
    return `
    WITH base AS (
      SELECT "scriptName" s, AVG(${SECS("")}) b
      FROM script_runs
      WHERE status='completed' AND "finishedAt" IS NOT NULL
        AND ${W("", recentDays + 7)}
        AND ${ts('"startedAt"')} <= ${minusDays(recentDays)}
        AND "scriptName" IS NOT NULL AND "scriptName" <> '(inline source)'${ex}
      GROUP BY "scriptName" HAVING COUNT(*) >= 3 AND AVG(${SECS("")}) >= 1)
    SELECT ${HOUR} h,
      AVG(${secs} / base.b) f, COUNT(*) n
    FROM script_runs r JOIN base ON base.s = r."scriptName"
    WHERE r.status='completed' AND r."finishedAt" IS NOT NULL AND ${W("r.", recentDays)}
    GROUP BY 1 HAVING COUNT(*) >= 5`;
  };
  const fleetSql = fleetSqlFor();

  // Positive and negative controls, all on bounded predicates.
  // posctl: an existence probe inside the window (LIMIT 1) instead of COUNT(*) over every row ever.
  const posSql = `SELECT 1 FROM script_runs r WHERE r.status='completed' AND r."finishedAt" IS NOT NULL
    AND ${W("r.", days)} AND ${secs} >= 10 LIMIT 1`;
  const negSql = `SELECT COUNT(*) FROM script_runs WHERE "scriptName"='zzz_no_such_script_xyz_negctl'`;

  // db_query caps rows at 1000 with no error. Page by scriptName (LIMIT pageSize, cursor = last name)
  // so the profile never truncates silently as the script count grows.
  // Page 0's `win` has no cursor, so its windowRows (column 18) is the WHOLE window. Later pages'
  // `win` only counts scriptName > cursor, so their windowRows are suffixes: never add them up.
  // rowsCounted = page 0's windowRows; rowsProcessed = sum of n across ALL pages (see below).
  let rowsCounted = 0;
  const rollupAll = async (): Promise<Row[]> => {
    const all: Row[] = [];
    let after = "";
    for (let page = 0; page < maxPages; page++) {
      const rows = await q(page === 0 ? "rollup" : "rollupPage", rollupSql(after));
      all.push(...rows);
      if (page === 0 && rows.length > 0) rowsCounted = Number(rows[0]![18]);
      if (rows.length < pageSize) break;
      after = ` AND r."scriptName" > '${String(rows[rows.length - 1]![0]).replace(/'/g, "''")}'`;
    }
    return all;
  };

  const [rollup, touts, fleetHourRows, posctl, negctl] = await Promise.all([
    rollupAll(),
    q("touts", toutSql),
    q("fleetHour", fleetSql),
    q("posctl", posSql),
    q("negctl", negSql),
  ]);

  const profile: Row[] = rollup.map((r) => r.slice(0, 5));

  const toutMap = new Map<string, { n: number; latest: string }>();
  const toutSinceMap = new Map<string, number>();
  for (const r of touts) {
    toutMap.set(String(r[0]), { n: Number(r[1]), latest: String(r[2]) });
    if (Number(r[3]) > 0) toutSinceMap.set(String(r[0]), Number(r[3]));
  }

  // ---- Era split ------------------------------------------------------------
  // peakBudgetUsed is a MAX over the whole window with no fix boundary, so a script whose
  // slowness was REPAIRED keeps advertising a pending outage for `days` more days. Anchor the
  // boundary on scripts.updatedAt (last source change), never on anyone's recollection of when
  // a fix landed. MAX(updatedAt) GROUP BY name collapses the global/agent-scope pair.
  // The before-era holds the SAME measures before the last source change, so the classifier can
  // ask "did our own fix make it worse?" and not only "is it slow?".
  const sinceMap = new Map<string, Era>();
  const beforeMap = new Map<string, Era>();
  const recentMap = new Map<string, { n: number; avgSecs: number }>();
  const spanMap = new Map<string, number[]>();
  for (const r of rollup) {
    const name = String(r[0]);
    const sN = Number(r[5]), bN = Number(r[11]), rN = Number(r[16]);
    if (sN > 0) {
      sinceMap.set(name, { n: sN, maxSecs: Number(r[6]), avgSecs: Number(r[7]), nearWall: Number(r[8]), changedAt: String(r[9]) });
    }
    if (bN > 0) {
      beforeMap.set(name, { n: bN, maxSecs: Number(r[12]), avgSecs: Number(r[13]), nearWall: Number(r[14]), changedAt: "" });
    }
    if (rN > 0) recentMap.set(name, { n: rN, avgSecs: Number(r[17]) });
    if (sN > 0 || bN > 0) spanMap.set(name, [sN, Number(r[10]), bN, Number(r[15])]);
  }

  const atRisk = profile
    .map((r) => {
      const name = String(r[0]);
      const maxSecs = Number(r[2]);
      const avgSecs = Number(r[3]);
      const t = toutMap.get(name);
      const sc = sinceMap.get(name);
      const peak = Number((maxSecs / ceiling).toFixed(2));

      const bc = beforeMap.get(name);
      let peakSinceChange: number | null = null;
      let peakBeforeChange: number | null = null;
      let avgSinceChange: number | null = null;
      let avgBeforeChange: number | null = null;
      let avgRatio: number | null = null;
      let nearWallShareSince: number | null = null;
      let nearWallShareBefore: number | null = null;
      let verdict = "no-source-row";
      if (sc) {
        peakSinceChange = Number((sc.maxSecs / ceiling).toFixed(2));
        avgSinceChange = sc.avgSecs;
        nearWallShareSince = sc.n ? Number((sc.nearWall / sc.n).toFixed(3)) : null;
        if (bc && bc.n >= minSince) {
          peakBeforeChange = Number((bc.maxSecs / ceiling).toFixed(2));
          avgBeforeChange = bc.avgSecs;
          nearWallShareBefore = bc.n ? Number((bc.nearWall / bc.n).toFixed(3)) : null;
          avgRatio = bc.avgSecs > 0 ? Number((sc.avgSecs / bc.avgSecs).toFixed(2)) : null;
        }
        // Key on the MEAN and the near-wall SHARE, NEVER on the peak: the peak is a single
        // run and routinely moves the WRONG way across a real regression (see below).
        const meanWorse = avgRatio !== null && avgRatio >= 1.15;
        const wallWorse =
          nearWallShareSince !== null && nearWallShareBefore !== null &&
          nearWallShareSince >= 0.1 && nearWallShareSince >= nearWallShareBefore * 1.5;
        if (sc.n < minSince) verdict = "too-few-runs-since-change";
        else if (meanWorse || wallWorse) verdict = "regressed-after-change";
        else if (peakSinceChange >= warnRatio) verdict = "live-risk";
        else verdict = "repaired-artifact";
      }
      return {
        script: name,
        runs: Number(r[1]),
        maxSecs,
        avgSecs,
        peakBudgetUsed: peak,
        peakSinceChange,
        peakBeforeChange,
        avgSinceChange,
        avgBeforeChange,
        avgRatio,
        nearWallShareSince,
        nearWallShareBefore,
        runsSinceChange: sc ? sc.n : 0,
        lastSourceChange: sc ? sc.changedAt : null,
        verdict,
        headroomSecs: ceiling - maxSecs,
        alreadyTimedOut: t ? t.n : 0,
        timeoutsSinceChange: toutSinceMap.get(name) ?? 0,
        lastTimeout: t ? t.latest : null,
        latestRun: String(r[4]),
      };
    })
    .filter((x) => x.peakBudgetUsed >= warnRatio)
    .sort((a, b) => (b.peakSinceChange ?? b.peakBudgetUsed) - (a.peakSinceChange ?? a.peakBudgetUsed));

  // The actionable subset. Read THIS, not atRisk, when deciding whether to dispatch a fix.
  // A fix that made things WORSE is strictly more actionable than a script that was merely
  // always slow: the change is the known cause, so revert/re-approach beats "give it time".
  // A fix can cut timeouts to zero while the mean and the near-wall share rise; the peak then
  // says "improved", which is why this class ignores it.
  // Do NOT narrow liveRisk to exclude this class: liveRisk is deliberately a SUPERSET of regressedAfterChange.
  const liveRisk = atRisk.filter(
    (x) => x.verdict === "live-risk" || x.verdict === "regressed-after-change",
  );
  // Recency split: the after-era is ONE mean over everything since the source change, so a
  // transient spike would mark a script regressed FOREVER even after it recovers.
  // => act on recentRatio, never avgRatio alone. runsPerDay* makes the volume confounder visible.
  // (recentMap and spanMap above come from the rollup: trailing recentDays after the change, and
  // run/day counts per era.)

  const fleetHour = new Map<string, number>();
  let fleetPeakHourRatio = 0;
  for (const fr of fleetHourRows) {
    const f = Number(fr[1]);
    if (Number.isFinite(f) && f > 0) {
      fleetHour.set(String(fr[0]), f);
      if (f > fleetPeakHourRatio) fleetPeakHourRatio = Math.round(f * 100) / 100;
    }
  }
  const regressedAfterChange = atRisk
    .filter((x) => x.verdict === "regressed-after-change")
    // persistence and fleetAdjustedRatio are re-judged below; mixShift is added to persistent rows.
    .map((x): Regression => {
      const rec = recentMap.get(x.script);
      const sp = spanMap.get(x.script) ?? [0, 0, 0, 0];
      const base = Number(x.avgBeforeChange) || 0;
      const recentRatio = rec && rec.n >= 3 && base > 0
        ? Math.round((rec.avgSecs / base) * 100) / 100 : null;
      const persistence: string = recentRatio === null
        ? "too-few-recent" : recentRatio >= 1.15 ? "persistent" : "recovered";
      const fleetAdjustedRatio: number | null = null; // set per persistent row in the loop below
      return {
        script: x.script, persistence, recentRatio, fleetAdjustedRatio,
        avgRecent: rec ? Math.round(rec.avgSecs * 100) / 100 : null,
        recentRuns: rec ? rec.n : 0, recentDays,
        avgBefore: x.avgBeforeChange, avgAfter: x.avgSinceChange, avgRatio: x.avgRatio,
        runsPerDayBefore: sp[3]! > 0 ? Math.round((sp[2]! / sp[3]!) * 10) / 10 : null,
        runsPerDayAfter: sp[1]! > 0 ? Math.round((sp[0]! / sp[1]!) * 10) / 10 : null,
        nearWallBefore: x.nearWallShareBefore, nearWallAfter: x.nearWallShareSince,
        peakBefore: x.peakBeforeChange, peakAfter: x.peakSinceChange,
        runsSinceChange: x.runsSinceChange, lastSourceChange: x.lastSourceChange,
      };
    })
    .sort((a, b) => {
      const rank = (p: string) => (p === "persistent" ? 0 : p === "too-few-recent" ? 1 : 2);
      return rank(a.persistence) - rank(b.persistence)
        || Number(b.recentRatio ?? 0) - Number(a.recentRatio ?? 0);
    });
  // Re-judge every persistent row on per-mode durations (see mixShiftCheck).
  // The rows are independent, so they run LANES-wide instead of in series.
  await mapLimit(regressedAfterChange.filter((x) => x.persistence === "persistent"), LANES, async (row) => {
    // Fleet load: divide each recent run by the fleet's slowdown in the SAME hour.
    {
      const nmF = String(row.script).replace(/'/g, "''");
      const rr = await q("fleetAdjustRow", `
        SELECT ${HOUR} h, ${secs} secs
        FROM script_runs r
        JOIN ${changes} s ON s.name = r."scriptName"
        WHERE r."scriptName" = '${nmF}' AND r.status='completed' AND r."finishedAt" IS NOT NULL
          AND ${W("r.", recentDays)} AND ${SC}
        LIMIT 900`);
      const baseF = Number(row.avgBefore) || 0;
      if (rr.length >= 3 && baseF > 0) {
        // Peers only: an hour with too few other runs (HAVING >= 5) gets no factor, so the run stays
        // unadjusted and a script that alone defines the fleet keeps its persistent verdict.
        const peerHour = new Map<string, number>();
        for (const fr of await q("fleetHourPeers", fleetSqlFor(String(row.script)))) {
          const f = Number(fr[1]);
          if (Number.isFinite(f) && f > 0) peerHour.set(String(fr[0]), f);
        }
        let sum = 0;
        for (const x of rr) { const f = peerHour.get(String(x[0])); sum += Number(x[1]) / (f && f > 0 ? f : 1); }
        const adj = Math.round(((sum / rr.length) / baseF) * 100) / 100;
        row.fleetAdjustedRatio = adj;
        if (adj < 1.15) { row.persistence = "fleet-load"; return; }
      }
    }
    const nm = String(row.script).replace(/'/g, "''");
    const rs = await q("mixShiftRow", `
      SELECT CASE WHEN ${BC} THEN 'b' ELSE 'r' END era, ${secs} secs
      FROM script_runs r
      JOIN ${changes} s
        ON s.name = r."scriptName"
      WHERE r."scriptName" = '${nm}' AND r.status='completed' AND r."finishedAt" IS NOT NULL
        AND ${W("r.", days)}
        AND (${BC} OR ${REC})
      LIMIT 900`);
    const ms = mixShiftCheck(
      rs.filter((x) => x[0] === "b").map((x) => Number(x[1])),
      rs.filter((x) => x[0] === "r").map((x) => Number(x[1])),
    );
    row.mixShift = ms;
    if (ms.mixShift) row.persistence = "mix-shift";
  });
  regressedAfterChange.sort((a, b) => {
    const rank = (p: string) => (p === "persistent" ? 0 : p === "too-few-recent" ? 1 : 2);
    return rank(String(a.persistence)) - rank(String(b.persistence))
      || Number(b.recentRatio ?? 0) - Number(a.recentRatio ?? 0);
  });
  const repairedArtifacts = atRisk
    .filter((x) => x.verdict === "repaired-artifact")
    .map((x) => ({ script: x.script, was: x.peakBudgetUsed, now: x.peakSinceChange, runsSinceChange: x.runsSinceChange }));

  const flagged = new Set(atRisk.map((x) => x.script));
  const missedByIndicator = [...toutMap.keys()].filter((k) => !flagged.has(k));

  const positiveControlOk = posctl.length > 0;
  const negativeControlHits = Number(negctl[0]?.[0] ?? 0);
  // Era-split control: if the join can never produce a row, EVERY verdict silently degrades to
  // "no-source-row" and the split reports nothing while still looking clean. Fail loudly instead.
  const eraJoinOk = sinceMap.size > 0;
  // Evidence control for the regression class: prove at least one script actually
  // produced rows in BOTH eras. An empty array must NOT read as "no regressions".
  let erasCompared = 0;
  for (const k of sinceMap.keys()) if (beforeMap.has(k)) erasCompared++;
  const regressionComparableOk = erasCompared > 0;
  // Evidence control for the recency split: prove the trailing-window read RAN.
  const recencySplitOk = recentMap.size > 0;
  // Mix-shift behavioural self-test: mix-only change => true; every run +30% => false;
  // a NEW slow mode => false. A guard that cannot say both yes and no is not a guard.
  const mixShiftSelfTestOk =
    mixShiftCheck([0, 0, 0, 0, 0, 24, 24], [0, 24, 0, 24, 0, 24]).mixShift === true &&
    mixShiftCheck([10, 10, 10, 30, 30], [13, 13, 13, 39, 39]).mixShift === false &&
    mixShiftCheck([1, 1, 1, 1], [1, 1, 25, 25]).mixShift === false;
  // Evidence control for the READ ITSELF: rows the rollup processed (sum of per-script n)
  // must equal the COUNT(*) of the same window taken in the same statement. A mismatch means the rollup
  // truncated (db_query row cap) or dropped rows in the join, and every verdict below is suspect.
  const rowsProcessed = profile.reduce((p, r) => p + Number(r[1]), 0);
  const evidenceRowsOk = rowsProcessed === rowsCounted && rowsCounted > 0;

  return {
    windowDays: days,
    ceilingSecs: ceiling,
    warnRatio,
    nearWallRatio,
    nearWallThresholdSecs: Math.round(ceiling * nearWallRatio * 10) / 10,
    howToRead:
      "⚠️ nearWallShare* IS MEASURED AT nearWallThresholdSecs (= ceilingSecs x nearWallRatio, default 0.83 -> 24.9s), " +
      "NOT at warnRatio (0.6). warnRatio drives ONLY the peak-based live-risk verdict, and the script order can invert " +
      "between the two thresholds. Read nearWallThresholdSecs, never a ratio. " +
      "peakBudgetUsed is the fraction of the timeout budget consumed by the WORST completed run " +
      "in the whole window. It is LAGGING: a script whose slowness was fixed keeps reporting a " +
      "high peak until the pre-fix runs age out. Read `verdict` and `liveRisk` instead — " +
      "peakSinceChange restricts the same measure to runs after the script's last source change " +
      "(scripts.updatedAt). verdict=live-risk means it is still true today and is the ONLY class " +
      "worth dispatching a fix on; repaired-artifact means the fix landed and held (compare " +
      "`was` vs `now`); too-few-runs-since-change means wait for more data; no-source-row means " +
      "the scriptName has no `scripts` row (inline/scratch/deleted) so no boundary exists. " +
      "A script can improve a lot and still be live-risk — that is not a contradiction. " +
      "verdict=regressed-after-change is the HIGHEST-priority class: the script got WORSE " +
      "after its own last source change, so the change is the known cause — revert or " +
      "re-approach rather than waiting. It keys on the MEAN (avgRatio >= 1.15) and the " +
      "near-wall SHARE, never the peak, because a single-run peak can move the OPPOSITE way " +
      "across a real regression. These rows are ALSO included in liveRisk, by design. ⛔ READ `persistence` AND `recentRatio` BEFORE `avgRatio`: the after-era mean is an AGGREGATE with no recency weighting, so a script that spiked once and then RECOVERED stays flagged forever (a lagging ratio). persistence='recovered' means the trailing-3d mean is back under 1.15x the before-era — do NOT dispatch a fix on it; 'persistent' is the only dispatchable class. Rows are sorted persistent-first, so ARRAY ORDER IS NOT avgRatio ORDER. Also compare runsPerDayBefore vs runsPerDayAfter: a mean that rose while invocation volume doubled is LOAD, not a bad edit. " +
      "persistence='fleet-load' means the script's recent slowdown matches the whole fleet's (fleetAdjustedRatio = the recent mean with each run divided by the fleet's slowdown in the same hour, < 1.15; see controls.fleetPeakHourRatio): the platform slowed, not the script - NOT dispatchable; re-read after the load episode ages out of the 3-day window. persistence='mix-shift' means the mean rose ONLY because a slow mode's SHARE grew (e.g. fast-only schedule slots disabled) while each mode's own duration held: NOT dispatchable, read mixShift.withinRatio. " +
      "⛔ An empty regressedAfterChange means nothing unless controls.regressionComparableOk " +
      "⚠️ CONFOUNDER — this class attributes to the change BOUNDARY, which is a correlation, " +
      "not a cause. A script whose INPUT CORPUS grew (an ingester, a widening scan window) " +
      "will show the same signature with no bad edit. Before dispatching a fix, check " +
      "whether rows-processed grew alongside runtime; a very large avgRatio on a " +
      "high-volume ingester is growth until proven otherwise. The actionable case is a " +
      "modest avgRatio on a script whose workload is FIXED. " +
      "is true (controls.erasCompared > 0) — read that field DIRECTLY, not controls.ok. " +
      "This remains a LEADING indicator: failure-rate audits only fire AFTER the outage. " +
      "Note: durable/workflow invocation paths have a larger budget than the one-off script-run " +
      "path, so a >ceiling entry that still completed ran on a different path — treat ceilingSecs " +
      "as the one-off script-run budget only.",
    scriptsProfiled: profile.length,
    liveRisk,
    regressedAfterChange,
    repairedArtifacts,
    atRisk,
    missedByIndicator,
    controls: {
      positiveControlOk,
      negativeControlHits,
      eraJoinOk,
      erasCompared,
      regressionComparableOk,
      recencySplitOk,
      fleetHoursMeasured: fleetHour.size, fleetPeakHourRatio,
      recentWindowScripts: recentMap.size,
      mixShiftSelfTestOk,
      evidenceRowsOk,
      rowsProcessed,
      rowsCounted,
      ok:
        positiveControlOk && negativeControlHits === 0 && eraJoinOk && regressionComparableOk && recencySplitOk &&
        mixShiftSelfTestOk && evidenceRowsOk,
    },
    ...(wantTimings ? { timingsMs: timings, queryCounts: counts } : {}),
  };
}
