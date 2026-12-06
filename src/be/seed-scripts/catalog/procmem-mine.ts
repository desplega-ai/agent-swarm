import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";

// Read-only. Mines completed tasks (status completed, statusKind agent) finished in the last
// `days` days, extracts each task's tool-call sequence from session_logs (claude stream-json
// tool_use blocks + codex item.completed command_execution/mcp_tool_call/web_search items),
// normalizes it, clusters repeats and returns the top candidate procedures. The dreaming
// workflow runs it nightly and hands `top` to the Lead synthesis as measured scriptify
// candidates. Never throws: a failed or incomplete read returns ok:false, error and an empty top.
// shortcut: Postgres only (session_logs JSON parsing in SQL), port to SQLite when an install needs it.
export const argsSchema = z.object({
  days: z.number().int().positive().max(30).default(14),
  windowMinutes: z.number().int().positive().max(1440).default(60).describe("Slice size. db_query caps a call at 1000 rows, so a slice must hold < 1000 tasks"),
  excludeAgentIds: z.array(z.string()).default([]).describe("Agents left out of the workers-only ranking (e.g. the Lead)"),
  top: z.number().int().positive().max(25).default(10),
  minSalient: z.number().int().min(1).default(3),
  jaccardMin: z.number().min(0).max(1).default(0.5),
  saveTo: z.string().optional().describe("Optional /afs path for the full JSON result"),
  clusterBy: z.enum(["anchors", "salient"]).default("anchors").describe("anchors: cluster on the set of named scripts + skills a task used (falls back to salient steps when it used < 2)"),
  includeAutomated: z.boolean().default(false).describe("Include schedule/workflow-born tasks in the ranking"),
});

// Step order is ingestion order: session_logs._rowid, then the block's position inside its
// line. lineNumber restarts at 0 on every iteration (and on every POST), so it cannot order
// a task that ran more than one iteration.
const TOK_SQL = `
WITH t AS (
  SELECT id, "agentId", provider, source, "taskType", "scheduleId", "workflowRunId", coalesce(title, left(task, 90)) ttl,
         extract(epoch FROM ("finishedAt" - "createdAt")) secs
  FROM agent_tasks
  WHERE status = 'completed' AND "statusKind" = 'agent'
    AND "finishedAt" >= $1::timestamptz AND "finishedAt" < $2::timestamptz
),
cl AS (
  SELECT s."taskId" tid, s."_rowid" ln, e.ord, e.v->>'name' nm, e.v->'input' inp
  FROM t JOIN session_logs s ON s."taskId" = t.id
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN s.content LIKE '{"type":"assistant"%' AND s.content LIKE '%"tool_use"%' AND pg_input_is_valid(s.content, 'jsonb') THEN (s.content::jsonb)->'message'->'content' ELSE '[]'::jsonb END) WITH ORDINALITY e(v, ord)
  WHERE e.v->>'type' = 'tool_use'
),
cx AS (
  SELECT s."taskId" tid, s."_rowid" ln, 1::bigint ord, (s.content::jsonb)->'item' it
  FROM t JOIN session_logs s ON s."taskId" = t.id
  WHERE s.content LIKE '{"type":"item.completed"%'
    AND (s.content LIKE '%"command_execution"%' OR s.content LIKE '%"mcp_tool_call"%' OR s.content LIKE '%"web_search"%')
    AND pg_input_is_valid(s.content, 'jsonb')
),
steps AS (
  SELECT tid, ln, ord, regexp_replace(nm, '^mcp__.*__', '') tool, inp->>'name' sname, inp->>'skill' skill, inp->>'command' cmd FROM cl
  UNION ALL
  SELECT tid, ln, ord, CASE it->>'type' WHEN 'command_execution' THEN 'Bash' WHEN 'web_search' THEN 'WebSearch' ELSE it->>'tool' END,
         it->'arguments'->>'name', it->'arguments'->>'skill', it->>'command'
  FROM cx WHERE it->>'type' IN ('command_execution', 'mcp_tool_call', 'web_search') AND coalesce(it->>'status', '') <> 'failed'
),
tok AS (
  SELECT tid, ln, ord, CASE
    WHEN tool = 'script-run' THEN 'script-run:' || coalesce(sname, 'inline')
    WHEN tool = 'Skill' THEN 'skill:' || coalesce(skill, '?')
    WHEN tool = 'Bash' THEN 'bash:' || coalesce(substring(regexp_replace(regexp_replace(coalesce(cmd, ''), '^/bin/(ba)?sh -lc [''"]?', ''), '^(cd [^&\\x3b]+(&&|\\x3b) *)', '') from '^([A-Za-z0-9_./-]+(?: [a-z][a-z-]+)?)'), '?')
    ELSE tool END tk
  FROM steps
),
agg AS (SELECT tid, count(*) n, string_agg(tk, '|' ORDER BY ln, ord) seq FROM tok GROUP BY tid)
SELECT t.id, t."agentId" agent, t.provider, t.source, t."taskType" ttype, (t."scheduleId" IS NOT NULL OR t."workflowRunId" IS NOT NULL) auto,
       t.ttl, round(t.secs) secs, coalesce(agg.n, 0) n, agg.seq
FROM t LEFT JOIN agg ON agg.tid = t.id`;

const BOILER = new Set([
  "ToolSearch", "TodoWrite", "store-progress", "get-task-details", "memory_rate", "memory-rate", "poll-task",
  "my-agent-info", "accept-steer", "script-run:task-context-gathering", "skill:work-on-task", "Skill", "skill:?",
]);
const GENERIC = new Set(["Read", "Edit", "Write", "MultiEdit", "Grep", "Glob", "LS", "NotebookEdit", "Monitor", "TaskOutput", "BashOutput", "KillShell"]);
const SALIENT_BASH = /^bash:(git|gh|agent-fs|bun|npm|npx|curl|docker|psql|ffmpeg|wrangler|vercel|linear|uv|python3? -m)( |$)/;
const DETERMINISTIC = /^(script-run:|bash:(git|gh|agent-fs|bun|npm|curl)|db-query|data-query|kv-|memory-search|memory-get|get-tasks|send-task|task-action|slack-|get-repos|get-swarm|list-|get-config|get-script-run|launch-script-run|defer-task|github|linear)/;
const JUDGMENT = /^(Agent|Task|WebFetch|WebSearch|skill:(researching|planning|implementing|reviewing))/;

function salient(tk: string): boolean {
  if (BOILER.has(tk) || GENERIC.has(tk)) return false;
  if (tk.startsWith("bash:")) return SALIENT_BASH.test(tk);
  return true;
}

export function signature(seq: string | null, cap = 15): string[] {
  const out: string[] = [];
  for (const tk of (seq ?? "").split("|")) {
    if (!tk || !salient(tk) || out.includes(tk)) continue;
    out.push(tk);
    if (out.length >= cap) break;
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let i = 0;
  for (const x of a) if (b.has(x)) i++;
  return i / (a.size + b.size - i || 1);
}
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] ?? 0; };

/** Mine repeated tool-call procedures from completed tasks and rank the clusters worth scripting. */
export default async function (rawArgs: unknown, ctx: ScriptContext) {
  if (ctx.db.dialect !== "postgres") return { ok: false, error: "procmem-mine needs Postgres", top: [] };
  try {
    return { ok: true, ...(await mine(argsSchema.parse(rawArgs ?? {}), ctx)) };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 300), top: [] };
  }
}

async function mine(args: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const end = Date.now();
  const start = end - args.days * 86400_000;
  const wins: [string, string][] = [];
  for (let a = start; a < end; a += args.windowMinutes * 60_000)
    wins.push([new Date(a).toISOString(), new Date(Math.min(a + args.windowMinutes * 60_000, end)).toISOString()]);

  type Row = { id: string; agent: string; provider: string; source: string; ttype: string | null; auto: boolean; ttl: string; secs: number; n: number; seq: string | null };
  const rows: Row[] = [];
  let maxWin = 0;
  const queue = [...wins];
  const worker = async () => {
    while (queue.length) {
      const w = queue.shift()!;
      const r = await ctx.db.query<Row>(TOK_SQL, [w[0], w[1]]);
      if (r.length >= 1000) throw new Error(`WINDOW_TRUNCATED: ${JSON.stringify(w)} returned ${r.length} rows`);
      maxWin = Math.max(maxWin, r.length);
      rows.push(...r);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const expected = Number((await ctx.db.query<{ n: number }>(`SELECT count(*) n FROM agent_tasks WHERE status = 'completed' AND "statusKind" = 'agent' AND "finishedAt" >= $1::timestamptz AND "finishedAt" < $2::timestamptz`, [new Date(start).toISOString(), new Date(end).toISOString()]))[0]?.n ?? -1);
  if (expected !== rows.length) throw new Error(`ROWCOUNT_MISMATCH: expected ${expected}, collected ${rows.length}`);
  const names = new Map((await ctx.db.query<{ id: string; name: string }>(`SELECT id, name FROM agents`, [])).map((a) => [a.id, a.name]));

  // coverage by harness
  const cov: Record<string, { tasks: number; withSteps: number; steps: number }> = {};
  for (const r of rows) {
    const c = (cov[r.provider ?? "null"] ??= { tasks: 0, withSteps: 0, steps: 0 });
    c.tasks++; if (Number(r.n) > 0) c.withSteps++; c.steps += Number(r.n);
  }

  // cluster
  const rank = (pool: Row[], topN: number) => {
  const sigs = new Map<string, Row[]>();
  for (const r of pool) {
    const s = signature(r.seq);
    if (s.length < args.minSalient) continue;
    const anchors = signature(r.seq, 50).filter((t) => (t.startsWith("script-run:") && t !== "script-run:inline") || t.startsWith("skill:"));
    const k = (args.clusterBy === "anchors" && anchors.length >= 2 ? [...anchors].sort() : s).join(" > ");
    (sigs.get(k) ?? sigs.set(k, []).get(k)!).push(r);
  }
  const ordered = [...sigs.entries()].sort((a, b) => b[1].length - a[1].length);
  type Cl = { rep: string[]; set: Set<string>; members: Row[]; sigCount: number; tokFreq: Map<string, number> };
  const clusters: Cl[] = [];
  for (const [k, members] of ordered) {
    const toks = k.split(" > "); const set = new Set(toks);
    let best: Cl | undefined; let bj = 0;
    for (const c of clusters) { const j = jaccard(set, c.set); if (j > bj) { bj = j; best = c; } }
    if (best && bj >= args.jaccardMin) { best.members.push(...members); best.sigCount++; }
    else { best = { rep: toks, set, members: [...members], sigCount: 1, tokFreq: new Map() }; clusters.push(best); }
  }
  for (const c of clusters) {
    c.tokFreq = new Map();
    const pos = new Map<string, number>();
    for (const r of c.members) { const sg = signature(r.seq, 50); sg.forEach((t, i) => { c.tokFreq.set(t, (c.tokFreq.get(t) ?? 0) + 1); pos.set(t, (pos.get(t) ?? 0) + i / sg.length); }); }
    c.rep = [...c.tokFreq.entries()].filter(([, n]) => n / c.members.length >= 0.5).sort((a, b) => b[1] - a[1]).slice(0, 14)
      .map(([t]) => t).sort((a, b) => pos.get(a)! / c.tokFreq.get(a)! - pos.get(b)! / c.tokFreq.get(b)!);
  }
  clusters.sort((a, b) => b.members.length - a.members.length);

  const top = clusters.filter((c) => c.members.length >= 3).sort((a, b) => b.members.reduce((x, r) => x + Number(r.n), 0) - a.members.reduce((x, r) => x + Number(r.n), 0)).slice(0, topN).map((c) => {
    const m = c.members;
    const core = c.rep.filter((t) => (c.tokFreq.get(t) ?? 0) / m.length >= 0.5);
    const det = core.filter((t) => DETERMINISTIC.test(t)).length / (core.length || 1);
    const scripted = core.filter((t) => t.startsWith("script-run:")).length / (core.length || 1);
    const judg = core.filter((t) => JUDGMENT.test(t)).length;
    let all = 0, gen = 0;
    for (const r of m) for (const t of (r.seq ?? "").split("|")) { if (!t) continue; all++; if (GENERIC.has(t) || (t.startsWith("bash:") && !SALIENT_BASH.test(t))) gen++; }
    const genericShare = gen / (all || 1);
    const verdict = scripted >= 0.5 ? "already script-backed"
      : det >= 0.7 && judg === 0 && genericShare < 0.35 ? "script"
      : det >= 0.4 ? "script the deterministic core, agent keeps judgment"
      : "procedure memory";
    const agents = new Set(m.map((r) => names.get(r.agent) ?? r.agent.slice(0, 8)));
    const types: Record<string, number> = {};
    for (const r of m) { const k = `${r.source}/${r.ttype ?? "-"}`; types[k] = (types[k] ?? 0) + 1; }
    const totalCalls = m.reduce((a, r) => a + Number(r.n), 0);
    return {
      count: m.length, totalToolCalls: totalCalls, signatures: c.sigCount, agents: [...agents].slice(0, 4),
      core: core.map((t) => `${t} ${Math.round(((c.tokFreq.get(t) ?? 0) / m.length) * 100)}%`),
      deterministicShare: Math.round(det * 100) / 100, scriptedShare: Math.round(scripted * 100) / 100, genericShare: Math.round(genericShare * 100) / 100,
      medianToolCalls: median(m.map((r) => Number(r.n))), medianMinutes: Math.round(median(m.map((r) => Number(r.secs))) / 6) / 10,
      verdict, topSourceTypes: Object.entries(types).sort((a, b) => b[1] - a[1]).slice(0, 2),
      samples: m.slice(0, 2).map((r) => ({ id: r.id, title: (r.ttl ?? "").replace(/\s+/g, " ").slice(0, 60) })),
    };
  }).sort((a, b) => b.totalToolCalls - a.totalToolCalls);
  return { sigs, clusters, top };
  };
  const pool = rows.filter((r) => (args.includeAutomated || !r.auto));
  const all = rank(pool, args.top);
  const workers = rank(pool.filter((r) => !args.excludeAgentIds.includes(r.agent)), args.top);
  const sigs = all.sigs, clusters = all.clusters;

  const result = {
    window: { from: new Date(start).toISOString(), to: new Date(end).toISOString(), windows: wins.length, maxRowsPerWindow: maxWin },
    totals: { completedAgentTasks: rows.length, automatedBorn: rows.filter((r) => r.auto).length, rankedPool: pool.length,
      withSignature: [...sigs.values()].reduce((a, b) => a + b.length, 0), distinctSignatures: sigs.size, clusters: clusters.length,
      clustersWith3plus: clusters.filter((c) => c.members.length >= 3).length,
      tasksInClusters3plus: clusters.filter((c) => c.members.length >= 3).reduce((a, c) => a + c.members.length, 0) },
    coverage: cov, topCount: all.top.length, top: all.top, workersTopCount: workers.top.length, workersTop: workers.top,
    workersTotals: { clusters: workers.clusters.length, clustersWith3plus: workers.clusters.filter((c) => c.members.length >= 3).length },
  };
  let savedTo: string | null = null;
  if (args.saveTo) {
    try { await ctx.fs.writeFile(args.saveTo, JSON.stringify(result, null, 1)); savedTo = args.saveTo; } catch (e) { savedTo = `ERROR ${String(e).slice(0, 120)}`; }
  }
  return { savedTo, ...result };
}
