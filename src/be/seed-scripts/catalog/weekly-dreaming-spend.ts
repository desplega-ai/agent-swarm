import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { cell, degraded, fileUrl, q, resolveWin, taskMd, utcTime, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  weeks: z.number().int().positive().optional(),
});

const usd = (n: unknown) => `$${(Number(n) || 0).toFixed(2)}`;
const pct = (cur: number, prev: number) => (prev > 0 ? `${cur >= prev ? "+" : ""}${(((cur - prev) / prev) * 100).toFixed(0)}%` : "n/a");

// A task counts against its root task (the parentTaskId chain), so a fan-out counts against what started it.
// The root row is a LEFT JOIN: a parentTaskId can point at a deleted task, and its spend must stay in the total.
const ROOT_SQL = `WITH RECURSIVE c AS (
    SELECT "taskId" AS tid, sum("totalCostUsd") AS usd FROM session_costs WHERE "createdAt" >= $1 AND "createdAt" < $2 AND "taskId" IS NOT NULL GROUP BY 1),
  up(tid, cur, depth) AS (SELECT tid, tid, 0 FROM c UNION ALL SELECT up.tid, t."parentTaskId", depth + 1 FROM up JOIN agent_tasks t ON t.id = up.cur WHERE t."parentTaskId" IS NOT NULL AND depth < 30),
  root AS (SELECT tid, cur AS rid FROM (SELECT tid, cur, row_number() OVER (PARTITION BY tid ORDER BY depth DESC) AS rn FROM up) x WHERE rn = 1)
  SELECT CASE WHEN rt.id IS NULL THEN 'root task deleted'
              WHEN rt."workflowRunId" IS NOT NULL THEN 'workflow: ' || coalesce(wf.name, '?')
              WHEN rt."scheduleId" IS NOT NULL THEN 'schedule: ' || coalesce(st.name, '?')
              ELSE 'started by ' || coalesce(rt.source, '?') END AS k,
         count(*) AS tasks, sum(c.usd) AS usd
  FROM c JOIN root ON root.tid = c.tid LEFT JOIN agent_tasks rt ON rt.id = root.rid
  LEFT JOIN workflow_runs r ON r.id = rt."workflowRunId" LEFT JOIN workflows wf ON wf.id = r."workflowId"
  LEFT JOIN scheduled_tasks st ON st.id = rt."scheduleId"
  GROUP BY 1 ORDER BY 3 DESC`;
const AGENT_SQL = `SELECT coalesce(ag.name, c."agentId", '?') AS k, count(*) AS sessions, sum(c."totalCostUsd") AS usd
  FROM session_costs c LEFT JOIN agents ag ON ag.id = c."agentId" WHERE c."createdAt" >= $1 AND c."createdAt" < $2 GROUP BY 1 ORDER BY 3 DESC`;
const MODEL_SQL = `SELECT coalesce(model, '?') || ' (' || coalesce(harness, '?') || ')' AS k, count(*) AS sessions, sum("totalCostUsd") AS usd,
    coalesce(sum("cacheReadTokens"), 0) AS cached, coalesce(sum("inputTokens"), 0) AS uncached,
    count(*) FILTER (WHERE "numTurns" <= 3 AND "totalCostUsd" >= 1) AS short_expensive
  FROM session_costs WHERE "createdAt" >= $1 AND "createdAt" < $2 GROUP BY 1 ORDER BY 3 DESC`;

const cachePct = (r: any) => {
  const all = Number(r.cached) + Number(r.uncached);
  return all > 0 ? Math.round((100 * Number(r.cached)) / all) : null;
};
const sum = (rows: any[]) => rows.reduce((x, r) => x + Number(r.usd), 0);

async function main(a: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const win = resolveWin(a);
  const weeks = a.weeks ?? 8;
  const s = win.windowStart;
  const e = win.windowEnd;
  const ps = new Date(Date.parse(s) - 7 * 86400000).toISOString();

  const total = async (from: string, to: string) => {
    const r = (await q(ctx, `SELECT coalesce(sum("totalCostUsd"), 0) AS usd, count(*) AS sessions, count(DISTINCT "taskId") AS tasks,
        coalesce(sum("totalCostUsd") FILTER (WHERE "taskId" IS NOT NULL), 0) AS task_usd,
        coalesce(sum("cacheReadTokens"), 0) AS cached, coalesce(sum("inputTokens"), 0) AS uncached
      FROM session_costs WHERE "createdAt" >= $1 AND "createdAt" < $2`, [from, to]))[0];
    return { usd: Number(r.usd), sessions: Number(r.sessions), tasks: Number(r.tasks), taskUsd: Number(r.task_usd), cacheReadPct: cachePct(r) };
  };
  const cur = await total(s, e);
  const prev = await total(ps, s);
  const series: Array<{ weekEnding: string; usd: number; sessions: number }> = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const to = new Date(Date.parse(e) - i * 7 * 86400000).toISOString();
    const r = i === 0 ? cur : await total(new Date(Date.parse(to) - 7 * 86400000).toISOString(), to);
    series.push({ weekEnding: to.slice(0, 10), usd: +r.usd.toFixed(2), sessions: r.sessions });
  }

  const split = async (sql: string, n: number) => {
    const rows = await q(ctx, sql, [s, e]);
    const before = new Map((await q(ctx, sql, [ps, s])).map((r: any) => [String(r.k), Number(r.usd)]));
    const top: any[] = rows.slice(0, n).map((r: any) => ({ key: String(r.k), usd: +Number(r.usd).toFixed(2), prevUsd: +(before.get(String(r.k)) ?? 0).toFixed(2), row: r }));
    return { rows, top };
  };
  const plain = (r: any) => ({ key: r.key, usd: r.usd, prevUsd: r.prevUsd });
  const root = await split(ROOT_SQL, 15);
  const agent = await split(AGENT_SQL, 12);
  const model = await split(MODEL_SQL, 10);
  const byRoot = root.top.map(plain);
  const byAgent = agent.top.map(plain);
  const byModel = model.top.map((r) => ({ ...plain(r), cacheReadPct: cachePct(r.row), shortExpensive: Number(r.row.short_expensive) }));
  const topTasks = (await q(ctx, `SELECT c."taskId" AS id, sum(c."totalCostUsd") AS usd, max(t.status) AS status, max(coalesce(t.title, substr(t.task, 1, 200))) AS title, max(ag.name) AS agent
      FROM session_costs c LEFT JOIN agent_tasks t ON t.id = c."taskId" LEFT JOIN agents ag ON ag.id = t."agentId"
      WHERE c."createdAt" >= $1 AND c."createdAt" < $2 AND c."taskId" IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [s, e])).map((r: any) => ({ id: String(r.id), usd: +Number(r.usd).toFixed(2), status: r.status, title: cell(r.title, 90), agent: r.agent }));
  const wasted = (await q(ctx, `SELECT coalesce(sum(c."totalCostUsd"), 0) AS usd, count(DISTINCT c."taskId") AS tasks FROM session_costs c JOIN agent_tasks t ON t.id = c."taskId"
      WHERE c."createdAt" >= $1 AND c."createdAt" < $2 AND t.status IN ('failed', 'cancelled')`, [s, e]))[0];

  // Every task-linked dollar has a root, and the per-agent split adds up to the total.
  const controls = {
    rootSumOk: Math.abs(sum(root.rows) - cur.taskUsd) < 0.05,
    agentSumOk: Math.abs(sum(agent.rows) - cur.usd) < 0.05,
    ok: false,
  };
  controls.ok = controls.rootSumOk && controls.agentSumOk;
  if (!controls.ok) throw new Error(`SPEND_CONTROLS_FAILED: ${JSON.stringify({ controls, rootSum: sum(root.rows), agentSum: sum(agent.rows), cur })}`);

  const totalUsd = +cur.usd.toFixed(2);
  const prevUsd = +prev.usd.toFixed(2);
  const failedSpend = { usd: +Number(wasted.usd).toFixed(2), tasks: Number(wasted.tasks) };
  const summary = { runDate: win.runDate, window: { start: s, end: e }, totalUsd, prevUsd, deltaPct: pct(totalUsd, prevUsd), sessions: cur.sessions, tasks: cur.tasks, cacheReadPct: cur.cacheReadPct, prevCacheReadPct: prev.cacheReadPct, failedSpend, series, byRoot, byAgent, byModel, topTasks, controls };

  const table = (rows: any[], label: string) => [
    `| ${label} | This week | Previous week | Change |`, `|---|---|---|---|`,
    ...rows.map((r) => `| ${cell(r.key, 70)} | ${usd(r.usd)} | ${usd(r.prevUsd)} | ${pct(r.usd, r.prevUsd)} |`), ``,
  ];
  const md = [
    `# Spend, week ending ${win.runDate}`, ``,
    `Window: ${utcTime(s)} to ${utcTime(e)}.`, ``,
    `## tl;dr`, ``,
    `- **${usd(totalUsd)}** this week vs ${usd(prevUsd)} the week before (${pct(totalUsd, prevUsd)}), over ${cur.sessions} sessions and ${cur.tasks} tasks.`, ``,
    `- ${usd(failedSpend.usd)} went to ${failedSpend.tasks} tasks that ended failed or cancelled.`, ``,
    `- Cache reads: ${cur.cacheReadPct ?? "n/a"}% of input tokens (previous week ${prev.cacheReadPct ?? "n/a"}%).`, ``,
    `## ${weeks}-week series`, ``, `| Week ending | Spend | Sessions |`, `|---|---|---|`, ...series.map((x) => `| ${x.weekEnding} | ${usd(x.usd)} | ${x.sessions} |`), ``,
    `## By what started the work (root task)`, ``, ...table(byRoot, "Root"),
    `## By agent`, ``, ...table(byAgent, "Agent"),
    `## By model`, ``,
    `| Model (harness) | This week | Previous week | Cache read | Short, expensive sessions |`, `|---|---|---|---|---|`,
    ...byModel.map((r) => `| ${cell(r.key, 70)} | ${usd(r.usd)} | ${usd(r.prevUsd)} | ${r.cacheReadPct ?? "n/a"}% | ${r.shortExpensive} |`), ``,
    `## Top 10 tasks`, ``, `| Task | Title | Agent | Status | Spend |`, `|---|---|---|---|---|`,
    ...topTasks.map((t) => `| ${taskMd(win, t.id)} | ${cell(t.title, 80)} | ${cell(t.agent, 30)} | ${t.status ?? "?"} | ${usd(t.usd)} |`), ``,
    `## Method`, ``,
    `- Source: the recorded session costs in the window. A session counts against the root task that started its chain. A short, expensive session has at most 3 turns and costs at least $1: a routing signal, not proof.`, ``,
  ].join("\n");
  const file = `${win.outDir}spend.md`;
  await writeChecked(ctx, file, md);
  await writeChecked(ctx, `${win.outDir}spend.json`, JSON.stringify(summary, null, 2));
  return { ok: true, file, link: fileUrl(win, file), totalUsd, prevUsd, deltaPct: summary.deltaPct, failedSpendUsd: failedSpend.usd, cacheReadPct: cur.cacheReadPct, topRoot: byRoot.slice(0, 3).map((r) => ({ key: r.key, usd: r.usd })), topTask: topTasks[0] ?? null, controls };
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  return await degraded("spend", () => main(argsSchema.parse(rawArgs ?? {}), ctx));
}
