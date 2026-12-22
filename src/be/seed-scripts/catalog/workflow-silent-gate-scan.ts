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


export const argsSchema = z.object({
  days: z.number().optional().describe("Lookback window in days (default 60)."),
  minStreak: z.number().optional().describe("Consecutive run-ending negative outcomes that flag a gate (default 5)."),
  minQuietDays: z.number().optional().describe("Days since the gate last passed that flag it (default 7)."),
  hvRunsPerDay: z.number().optional().describe("Runs in 24h that make a workflow high-volume (default 1000)."),
  hvDays: z.number().optional().describe("Window for high-volume workflows (default minQuietDays + 3)."),
  ignoreCacheHours: z.number().optional().describe("Re-read cached hour buckets newer than this many hours."),
  heavyRuns: z.number().optional().describe("Runs in the window that bucket a workflow (default 10 x hvRunsPerDay)."),
});

// WHY: a gate node that takes its negative port on every run, where that port has no successor,
// ends every run `completed` with no error. Audits that read FAILED statuses or durations never see
// it, so a lane downstream of a gate that rejects 100% of runs goes silent unnoticed.
// THE SIGNAL: per gate node, the streak of TERMINAL negative-port outcomes (the negative port was
// the last step of the run) since the node last took a non-negative port, plus how long that has
// lasted. A quiet "is there work?" gate has a short streak in time; a dead lane does not.
// ACKS: kv ns `silent-gate-ack` key `v1` = { "<workflowName>/<nodeId>": {reason, until:"YYYY-MM-DD", owner?} }.
// An ack with no parseable `until`, or a past one, does NOT suppress, so no suppression is
// permanent. A failed ack load fails OPEN (everything reported).
// All aggregation is in SQL: db_query caps a result at its row limit.
// COST: nextPort/startedAt sit after the large `input` column of workflow_run_steps, so every read
// of them walks overflow pages. Steps are read once per workflow batch. A workflow with more than
// hvRunsPerDay runs in 24h ("high-volume", HV) is judged on hvDays, and any workflow with more than
// heavyRuns runs in its window is read one hour bucket (runs by startedAt hour) at a time. Each
// FROZEN bucket's per-node rollup is stored in kv ns `silent-gate-scan-cache`. Frozen = the bucket
// ended >= 2h ago, no run in it is running/waiting, and its read matched an independent negative
// COUNT. A cached bucket is reused only while its run and step counts (index-only) still match.
// Per-node values are composed from buckets exactly (see composeNode); where a bucket's steps
// straddle the composed lastPos it is recounted live. Each db_query is timed: controls.maxQueryMs
// should stay <= half the per-query budget.

const NEG = "('false','fail','rejected')";
const ACK_NS = "silent-gate-ack";
const ACK_KEY = "v1";
const CACHE_NS = "silent-gate-scan-cache";
const CACHE_VER = 1;
const FREEZE_LAG_MS = 2 * 3600000;
const CHUNK_RUNS = 10000;
const LIVE_BUDGET_MS = 19000;
const LOW_BATCH_STEPS = 15000;
type Ack = { owner?: string; reason?: string; until?: string };

function rowsOf(res: any): any[] {
  const d = res?.data ?? res;
  const cols: string[] = d?.columns ?? [];
  const rows: any[] = d?.rows ?? [];
  if (!cols.length) return rows;
  return rows.map((r: any) => (Array.isArray(r) ? Object.fromEntries(cols.map((c, i) => [c, r[i]])) : r));
}

type Gate = { wid?: string; wf: string; nodeId: string; typ: string; enabled: number; n: number; neg: number; lastPos: string | null; firstRun: string; lastRun: string; streak: number; streakStart: string | null };
// Per bucket, per node: [typ, n, neg, lastPos, firstRun, lastRun, tnAll, tnMin, tnMax, negMin, negMax, tnOwn, negMinOwn]
// tn* = terminal negatives (the step is the run's last step), *Own = after this bucket's own lastPos.
type Agg = [string, number, number, string | null, string, string, number, string | null, string | null, string | null, string | null, number, string | null];
type Bucket = { runs: number; steps: number; neg: number; nodes: Record<string, Agg> };

function classify(g: Gate, nowMs: number, minStreak: number, minQuietDays: number) {
  const since = g.lastPos ?? g.firstRun;
  const quietDays = (nowMs - Date.parse(since.replace(" ", "T") + (since.length <= 19 ? "Z" : ""))) / 86400000;
  const flagged = g.streak >= minStreak && quietDays >= minQuietDays;
  return { flagged, quietDays: Math.round(quietDays * 10) / 10, neverPassedInWindow: g.lastPos == null };
}

const mn = (a: string | null, b: string | null) => (a == null ? b : b == null ? a : a < b ? a : b);
const mx = (a: string | null, b: string | null) => (a == null ? b : b == null ? a : a > b ? a : b);

// Compose one node's single-pass values from its bucket rollups. L = max lastPos. A bucket whose lastPos is L
// contributes its *Own fields. Any other bucket contributes everything (all after L), nothing (all at or
// before L), or is a straddle: its steps sit on both sides of L, so `recount(bk)` counts it exactly.
async function composeNode(parts: { bk: string; a: Agg }[], recount: (bk: string, L: string) => Promise<{ tn: number; negMin: string | null }>) {
  let typ = "", n = 0, neg = 0, L: string | null = null, firstRun: string | null = null, lastRun: string | null = null;
  for (const { a } of parts) { if (a[0] > typ) typ = a[0]; n += a[1]; neg += a[2]; L = mx(L, a[3]); firstRun = mn(firstRun, a[4]); lastRun = mx(lastRun, a[5]); }
  let streak = 0, streakStart: string | null = null, straddles = 0;
  for (const { bk, a } of parts) {
    const [, , , lp, , , tnAll, tnMin, tnMax, negMin, negMax, tnOwn, negMinOwn] = a;
    if (negMin == null) continue;
    if (L == null) { streak += tnAll; streakStart = mn(streakStart, negMin); continue; }
    if (lp === L) { streak += tnOwn; streakStart = mn(streakStart, negMinOwn); continue; }
    const tnSplit = tnAll > 0 && !(tnMin! > L) && !(tnMax! <= L);
    const ngSplit = !(negMin > L) && !(negMax! <= L);
    if (tnSplit || ngSplit) { straddles++; const r = await recount(bk, L); streak += r.tn; streakStart = mn(streakStart, r.negMin); continue; }
    if (tnAll > 0 && tnMin! > L) streak += tnAll;
    if (negMin > L) streakStart = mn(streakStart, negMin);
  }
  return { typ, n, neg, lastPos: L, firstRun: firstRun ?? "", lastRun: lastRun ?? "", streak, streakStart, straddles };
}

// JS mirror of bucketSql + the single-pass formula, for the composition self-test.
type SynStep = { run: number; bk: string; node: string; port: string | null; t: string };
function synAgg(steps: SynStep[]) {
  const runLast = new Map<number, string>();
  for (const s of steps) runLast.set(s.run, mx(runLast.get(s.run) ?? null, s.t)!);
  const out = new Map<string, Agg>();
  const key = (s: SynStep) => s.bk + "|" + s.node;
  for (const s of steps) {
    if (s.port == null) continue;
    const isNeg = ["false", "fail", "rejected"].includes(s.port);
    const a: Agg = out.get(key(s)) ?? ["t", 0, 0, null, s.t, s.t, 0, null, null, null, null, 0, null];
    a[1]++; if (isNeg) a[2]++; if (!isNeg) a[3] = mx(a[3], s.t); a[4] = mn(a[4], s.t)!; a[5] = mx(a[5], s.t)!;
    out.set(key(s), a);
  }
  for (const s of steps) {
    if (s.port == null || !["false", "fail", "rejected"].includes(s.port)) continue;
    const a = out.get(key(s))!; const term = runLast.get(s.run) === s.t;
    if (term) { a[6]++; a[7] = mn(a[7], s.t); a[8] = mx(a[8], s.t); }
    a[9] = mn(a[9], s.t); a[10] = mx(a[10], s.t);
    if (s.t > (a[3] ?? "0")) { if (term) a[11]++; a[12] = mn(a[12], s.t); }
  }
  return { out, runLast };
}
async function compositionSelfTest(): Promise<boolean> {
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let trial = 0; trial < 20; trial++) {
    const steps: SynStep[] = [];
    for (let run = 0; run < 60; run++) {
      const hour = Math.floor(run / 15); let t = hour * 3600 + (run % 15) * 200;
      const len = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < len; k++) {
        t += rnd() < 0.15 ? 3000 : 30;
        const r = rnd(); const port = r < 0.1 ? null : r < (trial % 4 === 0 ? 0.98 : 0.7) ? "false" : "true";
        steps.push({ run, bk: "b" + hour, node: k === 0 ? "g" : "x" + (k % 2), port, t: String(100000 + t) });
      }
    }
    const { out, runLast } = synAgg(steps);
    for (const node of new Set(steps.map((s) => s.node))) {
      const mine = steps.filter((s) => s.node === node && s.port != null);
      if (!mine.length) continue;
      const isNeg = (s: SynStep) => ["false", "fail", "rejected"].includes(s.port!);
      let L: string | null = null; for (const s of mine) if (!isNeg(s)) L = mx(L, s.t);
      const after = mine.filter((s) => isNeg(s) && s.t > (L ?? "0"));
      const want = { lastPos: L, streak: after.filter((s) => runLast.get(s.run) === s.t).length, streakStart: after.reduce<string | null>((m, s) => mn(m, s.t), null) };
      const parts = [...out.entries()].filter(([k]) => k.endsWith("|" + node)).map(([k, a]) => ({ bk: k.split("|")[0]!, a }));
      const got = await composeNode(parts, async (bk, L2) => {
        const xs = steps.filter((s) => s.bk === bk && s.node === node && s.port != null && isNeg(s) && s.t > L2);
        return { tn: xs.filter((s) => runLast.get(s.run) === s.t).length, negMin: xs.reduce<string | null>((m, s) => mn(m, s.t), null) };
      });
      if (got.lastPos !== want.lastPos || got.streak !== want.streak || got.streakStart !== want.streakStart || got.n !== mine.length) return false;
    }
  }
  return true;
}

const q = (s: string) => (__pg() ? (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?$/.test(String(s))
    ? (String(s).includes(" ")
      ? `(date_trunc('day', '${String(s)}'::timestamp) AT TIME ZONE 'UTC')`
      : `('${String(s)}'::timestamp AT TIME ZONE 'UTC')`)
    : `'${String(s).replace(/'/g, "''")}'`) : `'${String(s).replace(/'/g, "''")}'`);
// Same text format as SQLite datetime('now','-N days').
const sqlTs = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const nextHour = (bk: string) => new Date(Date.parse(bk + ":00:00Z") + 3600000).toISOString().slice(0, 13);

// The single-pass per-node formula over the runs matched by `runsWhere`.
// CROSS JOIN pins runs as the outer loop. With a plain JOIN and a small run set, SQLite scans ALL of
// workflow_run_steps in idx_wrs_runId order (to feed PARTITION BY runId without a sort).
const gateSql = (runsWhere: string, hi: string, having = "HAVING neg>0") => (__pg() ? `WITH runs AS MATERIALIZED (SELECT id, "workflowId" AS wid FROM workflow_runs WHERE ${runsWhere}),
st AS MATERIALIZED (SELECT r.wid, s."nodeId", s."nodeType", s."nextPort", s."startedAt", (s."nextPort" IN ${NEG}) AS "isNeg",
  MAX(s."startedAt") OVER (PARTITION BY s."runId") AS "runLast"
  FROM runs r JOIN workflow_run_steps s ON s."runId"=r.id WHERE s."startedAt" < ${q(hi)}),
per AS MATERIALIZED (SELECT wid, "nodeId", MAX("nodeType") AS typ, COUNT(*) AS n, COUNT(*) FILTER (WHERE "isNeg") AS neg,
  MAX(CASE WHEN NOT "isNeg" THEN "startedAt" END) AS "lastPos", MIN("startedAt") AS "firstRun", MAX("startedAt") AS "lastRun"
  FROM st WHERE "nextPort" IS NOT NULL GROUP BY 1,2 ${having ? 'HAVING COUNT(*) FILTER (WHERE "isNeg") > 0' : ""}),
stk AS (SELECT st.wid, st."nodeId", COUNT(*) FILTER (WHERE st."startedAt"=st."runLast") AS streak, MIN(st."startedAt") AS "streakStart"
  FROM st JOIN per ON per.wid=st.wid AND per."nodeId"=st."nodeId"
  WHERE st."isNeg" AND st."startedAt" > COALESCE(per."lastPos", '-infinity'::timestamptz) GROUP BY 1,2)
SELECT per.wid, w.name AS wf, per."nodeId", per.typ, w.enabled, per.n, per.neg, per."lastPos", per."firstRun", per."lastRun",
  COALESCE(stk.streak,0) AS streak, stk."streakStart"
FROM per JOIN workflows w ON w.id=per.wid LEFT JOIN stk ON stk.wid=per.wid AND stk."nodeId"=per."nodeId"` : `WITH runs AS MATERIALIZED (SELECT id, workflowId wid FROM workflow_runs WHERE ${runsWhere}),
st AS MATERIALIZED (SELECT r.wid, s.nodeId, s.nodeType, s.nextPort, s.startedAt, (s.nextPort IN ${NEG}) isNeg,
  MAX(s.startedAt) OVER (PARTITION BY s.runId) runLast
  FROM runs r CROSS JOIN workflow_run_steps s ON s.runId=r.id WHERE s.startedAt < ${q(hi)}),
per AS MATERIALIZED (SELECT wid, nodeId, MAX(nodeType) typ, COUNT(*) n, SUM(isNeg) neg,
  MAX(CASE WHEN NOT isNeg THEN startedAt END) lastPos, MIN(startedAt) firstRun, MAX(startedAt) lastRun
  FROM st WHERE nextPort IS NOT NULL GROUP BY 1,2 ${having}),
stk AS (SELECT st.wid, st.nodeId, SUM(st.startedAt=st.runLast) streak, MIN(st.startedAt) streakStart
  FROM st JOIN per ON per.wid=st.wid AND per.nodeId=st.nodeId
  WHERE st.isNeg AND st.startedAt > COALESCE(per.lastPos,'0') GROUP BY 1,2)
SELECT per.wid, w.name wf, per.nodeId, per.typ, w.enabled, per.n, per.neg, per.lastPos, per.firstRun, per.lastRun,
  COALESCE(stk.streak,0) streak, stk.streakStart
FROM per JOIN workflows w ON w.id=per.wid LEFT JOIN stk ON stk.wid=per.wid AND stk.nodeId=per.nodeId`);

// Per (hour bucket, node) rollup for one HV workflow; one row with nodeId NULL per bucket that has steps but no port.
const bucketSql = (runsWhere: string, hi: string) => (__pg() ? `WITH runs AS MATERIALIZED (SELECT id, to_char("startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24') AS bk FROM workflow_runs WHERE ${runsWhere}),
st AS MATERIALIZED (SELECT r.bk, s."nodeId", s."nodeType", s."nextPort", s."startedAt", (s."nextPort" IN ${NEG}) AS "isNeg",
  MAX(s."startedAt") OVER (PARTITION BY s."runId") AS "runLast"
  FROM runs r JOIN workflow_run_steps s ON s."runId"=r.id WHERE s."startedAt" < ${q(hi)}),
cnt AS (SELECT bk, COUNT(*) AS steps FROM st GROUP BY 1),
per AS MATERIALIZED (SELECT bk, "nodeId", MAX("nodeType") AS typ, COUNT(*) AS n, COUNT(*) FILTER (WHERE "isNeg") AS neg,
  MAX(CASE WHEN NOT "isNeg" THEN "startedAt" END) AS "lastPos", MIN("startedAt") AS "firstRun", MAX("startedAt") AS "lastRun"
  FROM st WHERE "nextPort" IS NOT NULL GROUP BY 1,2),
ng AS (SELECT st.bk, st."nodeId", COUNT(*) FILTER (WHERE st."startedAt"=st."runLast") AS "tnAll",
  MIN(CASE WHEN st."startedAt"=st."runLast" THEN st."startedAt" END) AS "tnMin", MAX(CASE WHEN st."startedAt"=st."runLast" THEN st."startedAt" END) AS "tnMax",
  MIN(st."startedAt") AS "negMin", MAX(st."startedAt") AS "negMax",
  COUNT(*) FILTER (WHERE st."startedAt"=st."runLast" AND st."startedAt" > COALESCE(per."lastPos", '-infinity'::timestamptz)) AS "tnOwn",
  MIN(CASE WHEN st."startedAt" > COALESCE(per."lastPos", '-infinity'::timestamptz) THEN st."startedAt" END) AS "negMinOwn"
  FROM st JOIN per ON per.bk=st.bk AND per."nodeId"=st."nodeId" WHERE st."isNeg" GROUP BY 1,2)
SELECT cnt.bk, cnt.steps, per."nodeId", per.typ, per.n, per.neg, per."lastPos", per."firstRun", per."lastRun",
  COALESCE(ng."tnAll",0) AS "tnAll", ng."tnMin", ng."tnMax", ng."negMin", ng."negMax", COALESCE(ng."tnOwn",0) AS "tnOwn", ng."negMinOwn"
FROM cnt LEFT JOIN per ON per.bk=cnt.bk LEFT JOIN ng ON ng.bk=per.bk AND ng."nodeId"=per."nodeId"` : `WITH runs AS MATERIALIZED (SELECT id, substr(startedAt,1,13) bk FROM workflow_runs WHERE ${runsWhere}),
st AS MATERIALIZED (SELECT r.bk, s.nodeId, s.nodeType, s.nextPort, s.startedAt, (s.nextPort IN ${NEG}) isNeg,
  MAX(s.startedAt) OVER (PARTITION BY s.runId) runLast
  FROM runs r CROSS JOIN workflow_run_steps s ON s.runId=r.id WHERE s.startedAt < ${q(hi)}),
cnt AS (SELECT bk, COUNT(*) steps FROM st GROUP BY 1),
per AS MATERIALIZED (SELECT bk, nodeId, MAX(nodeType) typ, COUNT(*) n, SUM(isNeg) neg,
  MAX(CASE WHEN NOT isNeg THEN startedAt END) lastPos, MIN(startedAt) firstRun, MAX(startedAt) lastRun
  FROM st WHERE nextPort IS NOT NULL GROUP BY 1,2),
ng AS (SELECT st.bk, st.nodeId, SUM(st.startedAt=st.runLast) tnAll,
  MIN(CASE WHEN st.startedAt=st.runLast THEN st.startedAt END) tnMin, MAX(CASE WHEN st.startedAt=st.runLast THEN st.startedAt END) tnMax,
  MIN(st.startedAt) negMin, MAX(st.startedAt) negMax,
  SUM(st.startedAt=st.runLast AND st.startedAt > COALESCE(per.lastPos,'0')) tnOwn,
  MIN(CASE WHEN st.startedAt > COALESCE(per.lastPos,'0') THEN st.startedAt END) negMinOwn
  FROM st JOIN per ON per.bk=st.bk AND per.nodeId=st.nodeId WHERE st.isNeg GROUP BY 1,2)
SELECT cnt.bk, cnt.steps, per.nodeId, per.typ, per.n, per.neg, per.lastPos, per.firstRun, per.lastRun,
  COALESCE(ng.tnAll,0) tnAll, ng.tnMin, ng.tnMax, ng.negMin, ng.negMax, COALESCE(ng.tnOwn,0) tnOwn, ng.negMinOwn
FROM cnt LEFT JOIN per ON per.bk=cnt.bk LEFT JOIN ng ON ng.bk=per.bk AND ng.nodeId=per.nodeId`);

export default async function (args: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  await __initDialect(ctx);
  const a = args ?? {};
  const t0 = Date.now();
  const days = a.days ?? 60;
  const minStreak = a.minStreak ?? 5;
  const minQuietDays = a.minQuietDays ?? 7;
  const hvRunsPerDay = a.hvRunsPerDay ?? 1000;
  const hvDays = Math.min(days, a.hvDays ?? minQuietDays + 3);
  const ignoreCacheHours = Math.max(0, a.ignoreCacheHours ?? 0);
  const heavyRuns = Math.max(1, Math.floor(a.heavyRuns ?? hvRunsPerDay * 10));
  const nowMs = Date.now();
  const reasons: string[] = [];
  const failedRes = (res: any) => res?.success === false || res?.data?.success === false;
  const errOf = (res: any) => String(res?.error ?? res?.data?.error ?? res?.message ?? "success:false");
  const queryMs: { label: string; ms: number }[] = [];
  const dbq = async (sql: string, label = "q") => {
    const tq = Date.now();
    let res: any = await ctx.swarm.db_query({ sql });
    // One retry on the shared 3-slot concurrency cap; a timeout is not retried.
    if (failedRes(res) && /concurrency/i.test(errOf(res))) { await new Promise((r) => setTimeout(r, 500)); res = await ctx.swarm.db_query({ sql }); }
    queryMs.push({ label, ms: Date.now() - tq });
    if (failedRes(res)) throw new Error(errOf(res));
    return rowsOf(res);
  };

  // Self-test of the classifier (both directions) — proves the verdict logic, independent of data.
  const iso = (d: number) => new Date(nowMs - d * 86400000).toISOString();
  const deadLane: Gate = { wf: "t", nodeId: "dead", typ: "raw-llm", enabled: 1, n: 15, neg: 15, lastPos: iso(40), firstRun: iso(60), lastRun: iso(1), streak: 15, streakStart: iso(39) };
  const quietGate: Gate = { wf: "t", nodeId: "quiet", typ: "property-match", enabled: 1, n: 400, neg: 350, lastPos: iso(2), firstRun: iso(60), lastRun: iso(0), streak: 13, streakStart: iso(2) };
  const classifierOk = classify(deadLane, nowMs, minStreak, minQuietDays).flagged === true && classify(quietGate, nowMs, minStreak, minQuietDays).flagged === false;
  if (!classifierOk) reasons.push("classifier self-test failed");
  // Self-test of bucket composition against the single-pass formula on synthetic runs (incl. straddles).
  const compositionOk = await compositionSelfTest();
  if (!compositionOk) reasons.push("composition self-test failed");
  const selfTestOk = classifierOk && compositionOk;

  const lo = sqlTs(nowMs - Math.max(1, Math.floor(days)) * 86400000);
  const hvLo = sqlTs(nowMs - Math.max(1, Math.floor(hvDays)) * 86400000);
  const hi = new Date(nowMs).toISOString();

  // Bucketed workflows (cheap: covering index on workflow_runs(workflowId, startedAt)). HV by rate
  // (> hvRunsPerDay in 24h) keeps the hvDays window; heavy only by window volume (> heavyRuns in `days`)
  // is bucketed over the full `days` window. A failed probe voids the run (evidenceOk false): without it
  // the single-pass read would swallow every heavy workflow and time out anyway.
  let hv: { wid: string; runs24h: number; runsInWindow: number; windowDays: number }[] = [];
  let hvProbeOk = true;
  const dayAgo = new Date(nowMs - 86400000).toISOString();
  try {
    const r = await dbq((__pg() ? `SELECT "workflowId" AS wid, COUNT(*) AS c, COUNT(*) FILTER (WHERE "startedAt" >= ${q(dayAgo)}) AS c24 FROM workflow_runs WHERE "startedAt" >= ${q(lo)} AND "startedAt" < ${q(hi)} GROUP BY 1 HAVING COUNT(*) > ${heavyRuns} OR COUNT(*) FILTER (WHERE "startedAt" >= ${q(dayAgo)}) > ${Math.floor(hvRunsPerDay)}` : `SELECT workflowId wid, COUNT(*) c, SUM(startedAt >= ${q(dayAgo)}) c24 FROM workflow_runs WHERE startedAt >= ${q(lo)} AND startedAt < ${q(hi)} GROUP BY 1 HAVING c > ${heavyRuns} OR c24 > ${Math.floor(hvRunsPerDay)}`), "volume-probe");
    hv = r.map((x: any) => { const c24 = Number(x.c24); return { wid: String(x.wid), runs24h: c24, runsInWindow: Number(x.c), windowDays: c24 > hvRunsPerDay ? hvDays : days }; });
  } catch (e) { hvProbeOk = false; reasons.push("volume probe failed, full window used for every workflow: " + String(e).slice(0, 160)); }
  const hvSet = new Set(hv.map((h) => h.wid));
  const wLoOf = new Map(hv.map((h) => [h.wid, h.windowDays === hvDays ? hvLo : lo]));
  const wDaysOf = new Map(hv.map((h) => [h.wid, h.windowDays]));
  const notHv = hv.length ? `workflowId NOT IN (${hv.map((h) => q(h.wid)).join(",")}) AND ` : "";
  // Non-HV runs: the full-window predicate. HV runs: the same text bound (startedAt >= hvLo), read per hour bucket.
  const hvPred = (wid: string, r = "") => (__pg() ? `${r}"workflowId"=${q(wid)} AND ${r}"startedAt" >= ${q(wLoOf.get(wid) ?? hvLo)} AND ${r}"startedAt" < ${q(hi)}` : `${r}workflowId=${q(wid)} AND ${r}startedAt >= ${q(wLoOf.get(wid) ?? hvLo)} AND ${r}startedAt < ${q(hi)}`);
  const hourPred = (bLo: string, bHi: string, r = "") => (__pg() ? `${r}"startedAt" >= ${q(bLo + ":00:00")} AND ${r}"startedAt" < ${q(bHi + ":00:00")}` : `${r}startedAt >= ${q(bLo + ":00:00")} AND ${r}startedAt < ${q(bHi + ":00:00")}`);

  // ---- Non-HV read. EVIDENCE control: per-node negatives must sum to an independent COUNT(*)
  // over the same predicate, so a rejected/empty read cannot pass.
  // The non-HV pass is split into workflow batches of <= LOW_BATCH_STEPS steps (index-only sizing).
  // gateSql is per-(workflow,node) and its window partitions by run, so a workflow batch yields
  // exactly the rows a single pass would. Each batch carries its own evidence COUNT; the totals must also match.
  let gates: Gate[] = [];
  let lowReadOk = true;
  let lowExpected = 0, lowRead = 0, lowAttempts = 0;
  const attemptMs: number[] = [];
  const lowBatches: { workflows: number; steps: number; attempts: number; ms: number; ok: boolean }[] = [];
  let sizes: { wid: string; steps: number }[] = [];
  try {
    sizes = (await dbq((__pg() ? `SELECT r."workflowId" AS wid, COUNT(s."runId") AS steps FROM workflow_runs r LEFT JOIN workflow_run_steps s ON s."runId"=r.id WHERE ${hv.length ? 'r."workflowId" NOT IN (' + hv.map((h) => q(h.wid)).join(",") + ") AND " : ""}r."startedAt" >= ${q(lo)} AND r."startedAt" < ${q(hi)} GROUP BY 1` : `SELECT r.workflowId wid, COUNT(s.runId) steps FROM workflow_runs r LEFT JOIN workflow_run_steps s ON s.runId=r.id WHERE ${notHv.replace(/^workflowId/, "r.workflowId")}r.startedAt >= ${q(lo)} AND r.startedAt < ${q(hi)} GROUP BY 1`), "nonhv-sizing")).map((x: any) => ({ wid: String(x.wid), steps: Number(x.steps) }));
    if (sizes.length >= 1000) throw new Error("sizing hit the row cap");
    // The running scan's own caller (a workflow run) is in the window: an empty sizing is a read that did not happen.
    if (!sizes.length) throw new Error("sizing returned no workflow");
  } catch (e) { lowReadOk = false; lowExpected = -1; reasons.push("non-HV sizing failed: " + String(e).slice(0, 160)); }
  const batches: { wid: string; steps: number }[][] = [];
  {
    let cur: { wid: string; steps: number }[] = []; let n = 0;
    for (const w of [...sizes].sort((x, y) => y.steps - x.steps)) {
      if (cur.length && n + w.steps > LOW_BATCH_STEPS) { batches.push(cur); cur = []; n = 0; }
      cur.push(w); n += w.steps;
    }
    if (cur.length) batches.push(cur);
  }
  for (const b of batches) {
    if (!lowReadOk) break;
    const pred = (__pg() ? `"workflowId" IN (${b.map((w) => q(w.wid)).join(",")}) AND "startedAt" >= ${q(lo)} AND "startedAt" < ${q(hi)}` : `workflowId IN (${b.map((w) => q(w.wid)).join(",")}) AND startedAt >= ${q(lo)} AND startedAt < ${q(hi)}`);
    const evSql = (__pg() ? `SELECT COUNT(*) AS c FROM workflow_run_steps s WHERE s."runId" IN (SELECT id FROM workflow_runs WHERE ${pred}) AND s."startedAt" < ${q(hi)} AND s."nextPort" IN ${NEG}` : `SELECT COUNT(*) c FROM workflow_run_steps s WHERE s.runId IN (SELECT id FROM workflow_runs WHERE ${pred}) AND s.startedAt < ${q(hi)} AND s.nextPort IN ${NEG}`);
    const tb = Date.now();
    let g: Gate[] = []; let ok = false; let ev = -1; let att = 0;
    while (att < 2) {
      att++; lowAttempts++;
      const ta = Date.now();
      g = []; ok = false; ev = -1;
      const [gr, er] = await Promise.allSettled([dbq(gateSql(pred, hi), "nonhv-gate"), dbq(evSql, "nonhv-evidence")]);
      if (gr.status === "fulfilled") { g = gr.value as Gate[]; ok = true; } else reasons.push(`non-HV batch ${lowBatches.length + 1} #${att} gate query failed: ` + String(gr.reason).slice(0, 160));
      if (er.status === "fulfilled") ev = Number(er.value[0]?.c ?? -1); else reasons.push(`non-HV batch ${lowBatches.length + 1} #${att} evidence count failed: ` + String(er.reason).slice(0, 160));
      attemptMs.push(Date.now() - ta);
      if (ok && g.length >= 1000) { ok = false; reasons.push(`non-HV batch ${lowBatches.length + 1}: row cap hit, result is a sample`); break; }
      if (ok && ev >= 0 && ev === g.reduce((s, x) => s + Number(x.neg || 0), 0)) break;
      if (Date.now() - t0 > 8000) break;
    }
    const read = g.reduce((s, x) => s + Number(x.neg || 0), 0);
    const bOk = ok && ev >= 0 && ev === read;
    lowBatches.push({ workflows: b.length, steps: b.reduce((n, w) => n + w.steps, 0), attempts: att, ms: Date.now() - tb, ok: bOk });
    if (!bOk) { lowReadOk = false; reasons.push(`non-HV batch ${lowBatches.length} evidence mismatch after ${att} attempt(s): COUNT ${ev} vs read ${read}`); }
    gates.push(...g);
    lowExpected = ev >= 0 && lowExpected >= 0 ? lowExpected + ev : -1;
    lowRead += read;
  }
  const lowEvidenceOk = lowReadOk && lowBatches.length === batches.length && lowExpected >= 0 && lowExpected === lowRead;
  if (!lowEvidenceOk) reasons.push(`non-HV evidence mismatch: ${lowBatches.length}/${batches.length} batches read, COUNT ${lowExpected} vs read ${lowRead}`);

  // ---- HV: hour buckets, cached when frozen.
  const hvStats: any[] = [];
  let hvEvidenceOk = true;
  let hvCompositionControlOk = true;
  const hvControl: any[] = [];
  const spot: { wid: string; bk: string; cached: Bucket }[] = [];
  const nameOf = new Map<string, { wf: string; enabled: number }>();
  const readers = new Map<string, (bLo: string, bHi: string) => Promise<{ out: Map<string, Bucket>; evBk: Map<string, number> }>>();
  if (hv.length) {
    try {
      for (const w of await dbq(`SELECT id, name, enabled FROM workflows WHERE id IN (${hv.map((h) => q(h.wid)).join(",")})`)) nameOf.set(String(w.id), { wf: String(w.name), enabled: Number(w.enabled) });
    } catch (e) { hvEvidenceOk = false; reasons.push("HV workflow names failed: " + String(e).slice(0, 160)); }
  }
  for (const h of hv) {
    const wid = h.wid;
    const st: any = { wid, windowDays: wDaysOf.get(wid), windowRuns: -1, buckets: 0, cached: 0, live: 0, frozenWritten: 0, uncovered: 0, liveNegCount: 0, liveNegRead: 0, straddles: 0, chunkMs: [] as number[], ms: 0 };
    hvStats.push(st);
    const tw = Date.now();
    let wfOk = true;
    let recounts = 0;
    const fail = (m: string) => { wfOk = false; hvEvidenceOk = false; reasons.push(`HV ${wid}: ${m}`); };
    // Index-only shape of the window: runs and steps per bucket, and buckets with an unfinished run.
    let shape: { bk: string; runs: number; steps: number }[] = [];
    const open = new Set<string>();
    // Sliced by 30 days: a 60-day window has up to 1440 hour rows and db_query caps at 1000.
    let capHit = false;
    try {
      const wLoMs = Date.parse((wLoOf.get(wid) ?? hvLo).replace(" ", "T") + "Z");
      for (let sLo = wLoMs; sLo < nowMs; sLo += 30 * 86400000) {
        const sHi = Math.min(nowMs, sLo + 30 * 86400000);
        const sl = (__pg() ? `${hvPred(wid, "r.")} AND r."startedAt" >= ${q(sLo === wLoMs ? (wLoOf.get(wid) ?? hvLo) : new Date(sLo).toISOString().slice(0, 13) + ":00:00")} AND r."startedAt" < ${q(sHi === nowMs ? hi : new Date(sHi).toISOString().slice(0, 13) + ":00:00")}` : `${hvPred(wid, "r.")} AND r.startedAt >= ${q(sLo === wLoMs ? (wLoOf.get(wid) ?? hvLo) : new Date(sLo).toISOString().slice(0, 13) + ":00:00")} AND r.startedAt < ${q(sHi === nowMs ? hi : new Date(sHi).toISOString().slice(0, 13) + ":00:00")}`);
        const part = await dbq((__pg() ? `SELECT to_char(r."startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24') AS bk, COUNT(*) AS runs, SUM((SELECT COUNT(*) FROM workflow_run_steps s WHERE s."runId"=r.id)) AS steps FROM workflow_runs r WHERE ${sl} GROUP BY 1 ORDER BY 1` : `SELECT substr(r.startedAt,1,13) bk, COUNT(*) runs, SUM((SELECT COUNT(*) FROM workflow_run_steps s WHERE s.runId=r.id)) steps FROM workflow_runs r WHERE ${sl} GROUP BY 1 ORDER BY 1`), "hv-shape");
        if (part.length >= 1000) capHit = true;
        shape.push(...part.map((x: any) => ({ bk: String(x.bk), runs: Number(x.runs), steps: Number(x.steps) })));
      }
      for (const x of await dbq((__pg() ? `SELECT to_char("startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24') AS bk FROM workflow_runs WHERE ${hvPred(wid)} AND status IN ('running','waiting') GROUP BY 1` : `SELECT substr(startedAt,1,13) bk FROM workflow_runs WHERE ${hvPred(wid)} AND status IN ('running','waiting') GROUP BY 1`), "hv-open")) open.add(String(x.bk));
    } catch (e) { fail("window shape failed: " + String(e).slice(0, 160)); continue; }
    if (capHit) { fail("window shape hit the row cap"); continue; }
    // Slice edges fall on hour boundaries (except the window's first edge), so no bucket is split; a
    // duplicate bk would mean it was, and composing it twice would double-count.
    if (new Set(shape.map((x) => x.bk)).size !== shape.length) { fail("window shape has a split hour bucket"); continue; }
    // Index-only cross-check: the sliced shape must account for every run in the window.
    try {
      const tot = Number((await dbq(`SELECT COUNT(*) c FROM workflow_runs WHERE ${hvPred(wid)}`, "hv-runcount"))[0]?.c ?? -1);
      const sum = shape.reduce((n, x) => n + x.runs, 0);
      st.windowRuns = tot;
      if (tot !== sum) { fail(`window shape covers ${sum} runs vs COUNT ${tot}`); continue; }
    } catch (e) { fail("window run count failed: " + String(e).slice(0, 160)); continue; }
    if (shape.some((x) => !/^\d{4}-\d\d-\d\dT\d\d$/.test(x.bk))) { fail("startedAt not ISO-T formatted; hour buckets undefined"); continue; }
    st.buckets = shape.length;
    // Cache: one kv key per (workflow, day) holding that day's frozen hour buckets.
    const cacheDays = new Map<string, Record<string, Bucket>>();
    try {
      const lr: any = await ctx.swarm.kv_list({ namespace: CACHE_NS, prefix: `v${CACHE_VER}/${wid}/`, limit: 1000 });
      for (const e of lr?.data?.entries ?? []) {
        const v = typeof e.value === "string" ? JSON.parse(e.value) : e.value;
        if (v?.v === CACHE_VER && v.hours && typeof v.hours === "object") cacheDays.set(String(e.key).split("/").pop()!, v.hours);
      }
    } catch (e) { reasons.push(`HV ${wid}: cache load failed, reading live: ` + String(e).slice(0, 120)); }
    const ignoreFrom = ignoreCacheHours ? new Date(nowMs - ignoreCacheHours * 3600000).toISOString().slice(0, 13) : "~";
    const have = new Map<string, Bucket>();
    const todo: { bk: string; runs: number; steps: number }[] = [];
    for (const s of shape) {
      const c = cacheDays.get(s.bk.slice(0, 10))?.[s.bk];
      if (c && c.runs === s.runs && c.steps === s.steps && !open.has(s.bk) && s.bk < ignoreFrom) { have.set(s.bk, c); spot.push({ wid, bk: s.bk, cached: c }); }
      else todo.push(s);
    }
    st.cached = have.size;
    // Live read, newest first, in contiguous chunks of <= CHUNK_RUNS runs.
    // A chunk also spans empty hours (no run, so nothing extra is read): merge when the bucket is the
    // next one down in `shape`, i.e. no cached bucket sits between. Sparse windows then need few reads.
    todo.sort((x, y) => (x.bk < y.bk ? 1 : -1));
    const shapeIdx = new Map(shape.map((x, i) => [x.bk, i]));
    const chunks: { lo: string; hi: string; items: typeof todo }[] = [];
    for (const s of todo) {
      const c = chunks[chunks.length - 1];
      if (c && shapeIdx.get(c.lo) === shapeIdx.get(s.bk)! + 1 && c.items.reduce((n, x) => n + x.runs, 0) + s.runs <= CHUNK_RUNS) { c.lo = s.bk; c.items.push(s); }
      else chunks.push({ lo: s.bk, hi: nextHour(s.bk), items: [s] });
    }
    const readBuckets = async (bLo: string, bHi: string) => {
      const where = `${hvPred(wid)} AND ${hourPred(bLo, bHi)}`;
      const evWhere = `${hvPred(wid, "r.")} AND ${hourPred(bLo, bHi, "r.")}`;
      const [rows, ev] = await Promise.all([
        dbq(bucketSql(where, hi), "hv-bucket"),
        dbq((__pg() ? `SELECT to_char(r."startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24') AS bk, COUNT(*) AS c FROM workflow_runs r JOIN workflow_run_steps s ON s."runId"=r.id WHERE ${evWhere} AND s."startedAt" < ${q(hi)} AND s."nextPort" IN ${NEG} GROUP BY 1` : `SELECT substr(r.startedAt,1,13) bk, COUNT(*) c FROM workflow_runs r CROSS JOIN workflow_run_steps s ON s.runId=r.id WHERE ${evWhere} AND s.startedAt < ${q(hi)} AND s.nextPort IN ${NEG} GROUP BY 1`), "hv-bucket-evidence"),
      ]);
      const out = new Map<string, Bucket>();
      for (const r of rows) {
        const b = out.get(r.bk) ?? { runs: 0, steps: Number(r.steps), neg: 0, nodes: {} };
        if (r.nodeId != null) {
          b.nodes[String(r.nodeId)] = [String(r.typ), Number(r.n), Number(r.neg), r.lastPos ?? null, r.firstRun, r.lastRun, Number(r.tnAll), r.tnMin ?? null, r.tnMax ?? null, r.negMin ?? null, r.negMax ?? null, Number(r.tnOwn), r.negMinOwn ?? null];
          b.neg += Number(r.neg);
        }
        out.set(String(r.bk), b);
      }
      const evBk = new Map<string, number>(ev.map((x: any) => [String(x.bk), Number(x.c)]));
      return { out, evBk };
    };
    // Persist newly frozen buckets after each chunk, so a run cut short still keeps its work
    // (single writer in practice; a lost write is only recomputed next run).
    const persist = async (fresh: { bk: string; b: Bucket }[]) => {
      const touched = new Set<string>();
      for (const f of fresh) { const d = f.bk.slice(0, 10); const m = cacheDays.get(d) ?? {}; m[f.bk] = f.b; cacheDays.set(d, m); touched.add(d); }
      for (const d of touched) {
        try {
          await ctx.swarm.kv_set({ namespace: CACHE_NS, key: `v${CACHE_VER}/${wid}/${d}`, value: { v: CACHE_VER, wid, day: d, hours: cacheDays.get(d)! }, ttlSeconds: Math.ceil((wDaysOf.get(wid) ?? hvDays) + 5) * 86400 });
          st.frozenWritten += fresh.filter((f) => f.bk.startsWith(d)).length;
        } catch (e) { reasons.push(`HV ${wid}: cache write ${d} failed: ` + String(e).slice(0, 120)); }
      }
    };
    let lastChunkMs = 0;
    for (const c of chunks) {
      if (Date.now() - t0 + lastChunkMs * 1.2 > LIVE_BUDGET_MS) { st.uncovered += c.items.length; continue; }
      const fresh: { bk: string; b: Bucket }[] = [];
      const tc = Date.now();
      try {
        const { out, evBk } = await readBuckets(c.lo, c.hi);
        for (const s of c.items) {
          const b = out.get(s.bk) ?? { runs: 0, steps: 0, neg: 0, nodes: {} };
          b.runs = s.runs;
          const evc = evBk.get(s.bk) ?? 0;
          st.liveNegCount += evc; st.liveNegRead += b.neg;
          if (evc !== b.neg) { fail(`bucket ${s.bk} evidence COUNT ${evc} vs read ${b.neg}`); continue; }
          if (b.steps > s.steps) { fail(`bucket ${s.bk} read ${b.steps} steps vs index ${s.steps}`); continue; }
          have.set(s.bk, b); st.live++;
          if (b.steps === s.steps && !open.has(s.bk) && Date.parse(nextHour(s.bk) + ":00:00Z") <= nowMs - FREEZE_LAG_MS) fresh.push({ bk: s.bk, b });
        }
      } catch (e) { st.uncovered += c.items.length; reasons.push(`HV ${wid} chunk ${c.lo}..${c.hi} failed: ` + String(e).slice(0, 120)); }
      lastChunkMs = Date.now() - tc;
      st.chunkMs.push(lastChunkMs);
      if (fresh.length) await persist(fresh);
    }
    if (st.uncovered) fail(`${st.uncovered} of ${shape.length} hour buckets not read inside the budget (cache warming; the next run continues)`);
    // Compose per node over every covered bucket.
    const recount = async (bk: string, nodeId: string, L: string) => {
      if (++recounts > 20) throw new Error("more than 20 straddle recounts");
      const where = `${hvPred(wid)} AND ${hourPred(bk, nextHour(bk))}`;
      const r = await dbq((__pg() ? `WITH runs AS MATERIALIZED (SELECT id FROM workflow_runs WHERE ${where}),
st AS MATERIALIZED (SELECT s."nodeId", s."nextPort", s."startedAt", MAX(s."startedAt") OVER (PARTITION BY s."runId") AS "runLast"
  FROM runs r JOIN workflow_run_steps s ON s."runId"=r.id WHERE s."startedAt" < ${q(hi)})
SELECT COUNT(*) FILTER (WHERE "startedAt"="runLast") AS tn, MIN("startedAt") AS "negMin" FROM st WHERE "nodeId"=${q(nodeId)} AND "nextPort" IN ${NEG} AND "startedAt" > ${q(L)}` : `WITH runs AS MATERIALIZED (SELECT id FROM workflow_runs WHERE ${where}),
st AS MATERIALIZED (SELECT s.nodeId, s.nextPort, s.startedAt, MAX(s.startedAt) OVER (PARTITION BY s.runId) runLast
  FROM runs r CROSS JOIN workflow_run_steps s ON s.runId=r.id WHERE s.startedAt < ${q(hi)})
SELECT COALESCE(SUM(startedAt=runLast),0) tn, MIN(startedAt) negMin FROM st WHERE nodeId=${q(nodeId)} AND nextPort IN ${NEG} AND startedAt > ${q(L)}`));
      return { tn: Number(r[0]?.tn ?? 0), negMin: r[0]?.negMin ?? null };
    };
    const composeAll = async (fromBk: string) => {
      const parts = new Map<string, { bk: string; a: Agg }[]>();
      for (const [bk, b] of have) if (bk >= fromBk) for (const [nodeId, ag] of Object.entries(b.nodes)) { const p = parts.get(nodeId) ?? []; p.push({ bk, a: ag }); parts.set(nodeId, p); }
      const res = new Map<string, Awaited<ReturnType<typeof composeNode>>>();
      for (const [nodeId, p] of parts) res.set(nodeId, await composeNode(p, (bk, L) => recount(bk, nodeId, L)));
      return res;
    };
    const meta = nameOf.get(wid) ?? { wf: wid, enabled: 1 };
    try {
      for (const [nodeId, c] of await composeAll("")) {
        st.straddles += c.straddles;
        if (c.neg > 0 && wfOk) gates.push({ wid, wf: meta.wf, nodeId, typ: c.typ, enabled: meta.enabled, n: c.n, neg: c.neg, lastPos: c.lastPos, firstRun: c.firstRun, lastRun: c.lastRun, streak: c.streak, streakStart: c.streakStart });
      }
    } catch (e) { fail("compose failed: " + String(e).slice(0, 160)); }
    // HV POSITIVE control: compose the last 3 hour buckets and re-derive the same nodes with the
    // single-pass formula over the same runs; every field must match.
    try {
      const fromBk = new Date(nowMs - 2 * 3600000).toISOString().slice(0, 13);
      const composed = await composeAll(fromBk);
      const ref = await dbq(gateSql((__pg() ? `${hvPred(wid)} AND "startedAt" >= ${q(fromBk + ":00:00")}` : `${hvPred(wid)} AND startedAt >= ${q(fromBk + ":00:00")}`), hi, ""), "hv-composition-ref");
      const bad: string[] = [];
      let compared = 0;
      for (const r of ref) {
        const c = composed.get(String(r.nodeId)); compared++;
        if (!c || c.n !== Number(r.n) || c.neg !== Number(r.neg) || c.lastPos !== (r.lastPos ?? null) || c.firstRun !== r.firstRun || c.lastRun !== r.lastRun || c.streak !== Number(r.streak) || c.streakStart !== (r.streakStart ?? null)) bad.push(String(r.nodeId));
      }
      for (const nodeId of composed.keys()) if (!ref.some((r: any) => String(r.nodeId) === nodeId)) bad.push(nodeId + " (missing in reference)");
      const ok = bad.length === 0 && compared > 0;
      hvControl.push({ wid, fromBucket: fromBk, nodesCompared: compared, mismatched: bad });
      if (!ok) { hvCompositionControlOk = false; reasons.push(`HV ${wid} composition control: ${compared ? "mismatch on " + bad.join(",") : "no step with a port in the last 3 buckets"}`); }
    } catch (e) { hvCompositionControlOk = false; reasons.push(`HV ${wid} composition control failed: ` + String(e).slice(0, 160)); }
    st.ms = Date.now() - tw;
    readers.set(wid, readBuckets);
  }
  // CACHE spot check: re-read one cached bucket live (rotates by hour) and require an identical rollup.
  let cacheSpotCheck: any = null;
  let cacheSpotCheckOk = true;
  if (spot.length) {
    const pick = spot[Math.floor(nowMs / 3600000) % spot.length]!;
    try {
      const { out } = await readers.get(pick.wid)!(pick.bk, nextHour(pick.bk));
      const live = out.get(pick.bk);
      const norm = (b: Bucket | undefined) => (b ? JSON.stringify({ steps: b.steps, neg: b.neg, nodes: Object.keys(b.nodes).sort().map((k) => [k, b.nodes[k]]) }) : "none");
      cacheSpotCheckOk = norm(live) === norm(pick.cached);
      cacheSpotCheck = { wid: pick.wid, bucket: pick.bk, match: cacheSpotCheckOk };
      if (!cacheSpotCheckOk) reasons.push(`cache spot check mismatch on ${pick.wid} ${pick.bk}`);
    } catch (e) { cacheSpotCheckOk = false; reasons.push("cache spot check failed: " + String(e).slice(0, 160)); }
  }

  // POSITIVE control: re-derive one live non-HV gate's lastPos / streak / streakStart with an
  // independent formula (terminal = NOT EXISTS a later step in the run) and require a match with streak > 0.
  // Probes the cheapest gate (fewest steps) that has a non-zero streak.
  let positiveControl: any = null;
  let probeOk = false;
  const probe = lowReadOk ? gates.filter((g) => Number(g.streak) > 0 && !hvSet.has(String(g.wid))).sort((x, y) => Number(x.n) - Number(y.n))[0] : undefined;
  if (!probe && lowReadOk) {
    // Nothing to probe: no gate has a streak, so `silent` is empty by construction. The read itself
    // is proven by evidenceOk and the classifier by the self-test.
    probeOk = true;
    positiveControl = { skipped: "no non-high-volume gate with a non-zero streak" };
  } else if (!probe) reasons.push("positive control: no gate with a non-zero streak to probe");
  else {
    try {
      const pSql = (__pg() ? `WITH s AS MATERIALIZED (SELECT s."runId", s."nextPort", s."startedAt" FROM workflow_run_steps s
  WHERE s."runId" IN (SELECT id FROM workflow_runs WHERE "workflowId"=${q(String(probe.wid))} AND "startedAt" >= ${q(lo)} AND "startedAt" < ${q(hi)})
    AND s."nodeId"=${q(probe.nodeId)} AND s."nextPort" IS NOT NULL AND s."startedAt" < ${q(hi)}),
lp AS (SELECT MAX("startedAt") AS v FROM s WHERE "nextPort" NOT IN ${NEG})
SELECT (SELECT v FROM lp) AS "lastPos",
  (SELECT COUNT(*) FROM s WHERE "nextPort" IN ${NEG} AND "startedAt" > COALESCE((SELECT v FROM lp), '-infinity'::timestamptz)
     AND NOT EXISTS (SELECT 1 FROM workflow_run_steps s2 WHERE s2."runId"=s."runId" AND s2."startedAt" > s."startedAt" AND s2."startedAt" < ${q(hi)})) AS streak,
  (SELECT MIN("startedAt") FROM s WHERE "nextPort" IN ${NEG} AND "startedAt" > COALESCE((SELECT v FROM lp), '-infinity'::timestamptz)) AS "streakStart"` : `WITH s AS MATERIALIZED (SELECT s.runId, s.nextPort, s.startedAt FROM workflow_run_steps s
  WHERE s.runId IN (SELECT id FROM workflow_runs WHERE workflowId=${q(String(probe.wid))} AND startedAt >= ${q(lo)} AND startedAt < ${q(hi)})
    AND s.nodeId=${q(probe.nodeId)} AND s.nextPort IS NOT NULL AND s.startedAt < ${q(hi)}),
lp AS (SELECT MAX(startedAt) v FROM s WHERE nextPort NOT IN ${NEG})
SELECT (SELECT v FROM lp) lastPos,
  (SELECT COUNT(*) FROM s WHERE nextPort IN ${NEG} AND startedAt > COALESCE((SELECT v FROM lp),'0')
     AND NOT EXISTS (SELECT 1 FROM workflow_run_steps s2 WHERE s2.runId=s.runId AND s2.startedAt > s.startedAt AND s2.startedAt < ${q(hi)})) streak,
  (SELECT MIN(startedAt) FROM s WHERE nextPort IN ${NEG} AND startedAt > COALESCE((SELECT v FROM lp),'0')) streakStart`);
      const p = (await dbq(pSql, "positive-control"))[0] ?? {};
      const expected = { lastPos: probe.lastPos ?? null, streak: Number(probe.streak), streakStart: probe.streakStart ?? null };
      const got = { lastPos: p.lastPos ?? null, streak: Number(p.streak), streakStart: p.streakStart ?? null };
      probeOk = expected.streak > 0 && expected.lastPos === got.lastPos && expected.streak === got.streak && expected.streakStart === got.streakStart;
      positiveControl = { key: `${probe.wf}/${probe.nodeId}`, expected, got };
      if (!probeOk) reasons.push("positive control mismatch on " + positiveControl.key);
    } catch (e) { reasons.push("positive control failed: " + String(e).slice(0, 200)); }
  }
  const positiveControlOk = probeOk && hvCompositionControlOk && cacheSpotCheckOk;

  // NEGATIVE control: a runtime-built workflow id cannot match anything.
  let negHits = -1;
  try {
    const bogus = "nx-" + Math.random().toString(36).slice(2) + "-" + nowMs;
    const nr = await dbq((__pg() ? `SELECT COUNT(*) AS c FROM workflow_runs WHERE "workflowId"='${bogus}'` : `SELECT COUNT(*) c FROM workflow_runs WHERE workflowId='${bogus}'`));
    negHits = Number(nr[0]?.c ?? -1);
  } catch (e) { reasons.push("negative control failed: " + String(e).slice(0, 200)); }
  if (negHits !== 0) reasons.push("negative control non-zero");

  let acks: Record<string, Ack> = {};
  let ackLoadOk = false;
  try {
    // A missing key is an empty registry, not a failed load.
    const raw: any = await ctx.swarm.kv_getOrNull({ namespace: ACK_NS, key: ACK_KEY });
    const v = raw?.data?.value ?? raw?.value ?? null;
    const parsed = typeof v === "string" ? JSON.parse(v) : v;
    if (parsed && typeof parsed === "object") acks = parsed as Record<string, Ack>;
    ackLoadOk = true;
  } catch { ackLoadOk = false; }
  const ackState = (key: string) => {
    const a = acks[key];
    if (!a) return null;
    const t = a.until && typeof a.until === "string" ? Date.parse(a.until.length <= 10 ? `${a.until}T23:59:59Z` : a.until) : NaN;
    return { ...a, expired: !(t > nowMs) };
  };

  const evidenceOk = hvProbeOk && lowEvidenceOk && hvEvidenceOk;
  const maxQuery = queryMs.reduce((m, x) => (x.ms > m.ms ? x : m), { label: "none", ms: 0 });
  // Headroom flag, not a gate: >5s means under 2x headroom on a 10s per-query budget.
  const queryHeadroomOk = maxQuery.ms <= 5000;
  if (!queryHeadroomOk) reasons.push(`slowest db_query ${maxQuery.label} took ${maxQuery.ms}ms (> 5000ms, under 2x headroom)`);
  const readNeg = gates.reduce((s, g) => s + Number(g.neg || 0), 0);
  const silent: any[] = [];
  const acknowledged: any[] = [];
  for (const g of gates) {
    const c = classify(g, nowMs, minStreak, minQuietDays);
    if (!c.flagged) continue;
    const key = `${g.wf}/${g.nodeId}`;
    const row = { key, nodeType: g.typ, workflowEnabled: !!g.enabled, streak: Number(g.streak), quietDays: c.quietDays, neverPassedInWindow: c.neverPassedInWindow, lastPositive: g.lastPos, streakStart: g.streakStart, lastRun: g.lastRun, runsInWindow: Number(g.n), windowDays: wDaysOf.get(String(g.wid)) ?? days };
    const a = ackState(key);
    if (a && !a.expired) acknowledged.push({ ...row, ack: { reason: a.reason, until: a.until, owner: a.owner } });
    else silent.push(a ? { ...row, ackExpired: true, ack: { reason: a.reason, until: a.until } } : row);
  }
  silent.sort((x, y) => y.quietDays - x.quietDays);

  const ok = selfTestOk && evidenceOk && positiveControlOk && negHits === 0;
  return {
    windowDays: days, minStreak, minQuietDays,
    highVolume: { hvRunsPerDay, hvDays, heavyRuns, workflows: hv, buckets: hvStats },
    howToRead: "`silent` = a gate whose NEGATIVE port ended every run for >= minStreak runs and >= minQuietDays since it last passed: the lane downstream of it has produced nothing while every run read `completed`. Treat each as a finding until its owner confirms the quiet is by design, then register a DATED ack (kv ns silent-gate-ack / v1). An empty `silent` means nothing unless controls.evidenceOk is true — read that field DIRECTLY, not controls.ok. A high-volume workflow whose buckets could not all be read contributes no rows (see controls.reasons). A workflow with workflowEnabled:false is dormant, not dead. A row's `windowDays` is the window it was judged on: high-volume workflows (> highVolume.hvRunsPerDay runs in 24h) use highVolume.hvDays, so their lastPositive/streak/runsInWindow only count that window; a workflow bucketed only for window volume (> highVolume.heavyRuns runs in windowDays) keeps the full window. High-volume workflows are read per hour bucket; frozen buckets come from kv ns silent-gate-scan-cache (highVolume.buckets says how many were cached vs read live).",
    silent, acknowledged,
    gateNodesScanned: gates.length,
    durationMs: Date.now() - t0,
    controls: { selfTestOk, evidenceOk, expectedNegativeSteps: lowExpected, readNegativeSteps: lowRead, totalNegativeSteps: readNeg, readAttempts: lowAttempts, attemptMs, lowBatches, positiveControlOk, positiveControl, hvCompositionControl: hvControl, cacheSpotCheck, negativeControlHits: negHits, ackLoadOk, maxQueryMs: maxQuery.ms, maxQueryLabel: maxQuery.label, queryHeadroomOk, queries: queryMs.length, slowQueries: [...queryMs].sort((x, y) => y.ms - x.ms).slice(0, 5), reasons, ok },
  };
}

