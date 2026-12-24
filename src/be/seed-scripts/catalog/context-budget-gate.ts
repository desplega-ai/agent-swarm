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
  agentName: z.string().optional().describe("Limit to one agent (default: all agents with any identity blob)."),
  setBaseline: z.boolean().optional().describe("Overwrite the stored baseline with today's sizes. Do this only after a deliberate prune."),
  effectiveCap: z.number().int().positive().optional().describe("claudeMd tail-cut threshold in JS chars (default 19850). A claudeMd longer than this is flagged 'tail-cut risk'."),
  budgets: z
    .record(z.string(), z.number().int().positive())
    .optional()
    .describe("Per-surface char budgets that override the defaults, e.g. {\"soulMd\": 8000}."),
});

// The delivered claudeMd slice is min(20000, 120000 minus the prompt before it), so a file just
// under 20000 can still lose its tail. A claudeMd longer than effectiveCap lands in overBudget with
// reason 'tail-cut risk' and lastIntactRule (the last numbered-rule line that ends before the cap).
const DEFAULT_EFFECTIVE_CAP = 19850;
const RULE_LINE = /^(\d+)\.\s/;

function tailCutCheck(text: string, cap: number) {
  const jsChars = text.length;
  let lastIntactRule: number | null = null;
  let lastRule: number | null = null;
  let pos = 0;
  for (const line of text.split("\n")) {
    const end = pos + line.length; // index just past the line's last char
    const m = RULE_LINE.exec(line);
    if (m) {
      lastRule = Number(m[1]);
      if (end <= cap) lastIntactRule = Number(m[1]);
    }
    pos = end + 1;
  }
  return { flagged: jsChars > cap, jsChars, lastIntactRule, lastRule };
}

function fixture(chars: number) {
  let s = "# Fixture\n";
  for (let i = 1; s.length < chars; i++) s += `${i}. **Rule ${i}.** ${"x".repeat(180)}\n`;
  return s.slice(0, chars);
}

// Per-surface budgets in characters. soulMd, identityMd and claudeMd are prepended to every session
// of the agent, so their cost is per session. claudeMd is cut at BOOTSTRAP_MAX_CHARS (20000) and
// soul/identity match the identity-field write budgets (src/utils/identity-field-budget.ts).
const INJECTED_BUDGETS: Record<string, number> = {
  claudeMd: 20000,
  soulMd: 10000,
  identityMd: 10000,
};
// Measured and drift-tracked, never counted as per-session cost: toolsMd is read on demand from
// /workspace/TOOLS.md, and heartbeatMd only feeds the heartbeat and boot-triage task bodies.
const NON_INJECTED_BUDGETS: Record<string, number> = {
  toolsMd: 20000,
  heartbeatMd: 40000,
};
const SURFACES = [...Object.keys(INJECTED_BUDGETS), ...Object.keys(NON_INJECTED_BUDGETS)];
const KV_NS = "context-budget-gate";
const KV_KEY = "v1/baseline";
// Growth over the baseline that counts as drift even when still under budget.
const DRIFT_PCT = 15;

export default async function (rawArgs: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  await __initDialect(ctx);
  const args = (rawArgs ?? {}) as z.infer<typeof argsSchema>;
  const effectiveCap = args.effectiveCap ?? DEFAULT_EFFECTIVE_CAP;
  const BUDGETS: Record<string, number> = { ...INJECTED_BUDGETS };
  for (const [s, n] of Object.entries(args.budgets ?? {})) if (s in BUDGETS) BUDGETS[s] = n;
  const cols = SURFACES.map((s) => `COALESCE(length(${s}),0) AS ${s}`).join(", ");
  const res = (await ctx.swarm.db_query({
    sql: __pg()
      ? "SELECT name, " + SURFACES.map((s) => 'COALESCE(length("' + s + '"),0) AS "' + s + '"').join(", ") + " FROM agents ORDER BY name"
      : `SELECT name, ${cols} FROM agents ORDER BY name`,
  })) as { data?: { rows?: unknown[][] } };
  const rows = (res?.data?.rows ?? []) as unknown[][];

  // Only rows whose SQL length is near the cap can exceed it in JS units; read just those.
  const tailRes = (await ctx.swarm.db_query({
    sql: __pg()
      ? 'SELECT name, "claudeMd" FROM agents WHERE length("claudeMd") > $1'
      : "SELECT name, claudeMd FROM agents WHERE length(claudeMd) > $1",
    params: [effectiveCap - 500],
  })) as any;
  const tailData = tailRes?.data ?? tailRes;
  const tailRows: unknown[][] = Array.isArray(tailData?.rows) ? tailData.rows : [];
  const tailText = new Map<string, string>();
  for (const r of tailRows) tailText.set(String(r[0]), String(r[1] ?? ""));
  // A failed (e.g. 429) or truncated tail read must void the verdict, never drop the warning:
  // its rows must match the near-cap rows the main read already counted.
  const tailExpected = rows.filter((r) => Number(r[1]) > effectiveCap - 500).length;
  const tailQueryOk =
    !!tailRes && tailRes.success !== false && !tailRes.error && !tailData?.error &&
    tailData?.success !== false && !tailRes.truncation?.truncated && !tailData?.truncation?.truncated &&
    tailData?.truncated !== true && Array.isArray(tailData?.rows) && tailRows.length === tailExpected;

  // Controls: the instrument must be able to fire, and only on what we mean.
  const positiveControlOk = rows.some((r) => SURFACES.some((_, i) => Number(r[i + 1]) > 0));
  const negativeControlHits = rows.filter((r) => String(r[0]) === "zzz_no_such_agent_xyz").length;
  // Evidence: rows read equal the table count. Fixtures prove the tail-cut check fires on 19,900
  // chars and stays quiet on 19,000 (fixed 19850 cap, independent of effectiveCap).
  const countRes = (await ctx.swarm.db_query({ sql: "SELECT COUNT(*) FROM agents" })) as { data?: { rows?: unknown[][] } };
  const agentsCount = Number(countRes?.data?.rows?.[0]?.[0] ?? -1);
  const posFixture = tailCutCheck(fixture(19900), DEFAULT_EFFECTIVE_CAP);
  const negFixture = tailCutCheck(fixture(19000), DEFAULT_EFFECTIVE_CAP);
  const tailCut = {
    effectiveCap,
    rowsRead: rows.length,
    agentsCount,
    evidenceOk: rows.length > 0 && rows.length === agentsCount,
    positiveFixtureFlagged:
      posFixture.flagged && posFixture.lastIntactRule !== null && posFixture.lastIntactRule < (posFixture.lastRule ?? 0),
    negativeFixtureFlagged: negFixture.flagged,
    tailRowsExpected: tailExpected,
    tailRowsRead: tailRows.length,
    tailQueryOk,
  };
  const tailCutOk = tailCut.evidenceOk && tailQueryOk && tailCut.positiveFixtureFlagged && !tailCut.negativeFixtureFlagged;
  const controls = {
    positiveControlOk,
    negativeControlHits,
    tailCut,
    ok: positiveControlOk && negativeControlHits === 0 && tailCutOk,
  };

  // Baseline (kv_getOrNull returns null on a missing key rather than throwing).
  const prevRaw = (await ctx.swarm.kv_getOrNull({ namespace: KV_NS, key: KV_KEY })) as
    | { data?: { value?: unknown }; value?: unknown }
    | null;
  let baseline: Record<string, Record<string, number>> = {};
  let baselineAt: string | null = null;
  const rawVal = (prevRaw as { data?: { value?: unknown } })?.data?.value ?? (prevRaw as { value?: unknown })?.value;
  if (rawVal) {
    const parsed = typeof rawVal === "string" ? JSON.parse(rawVal) : rawVal;
    baseline = (parsed?.sizes ?? {}) as Record<string, Record<string, number>>;
    baselineAt = (parsed?.at ?? null) as string | null;
  }

  const sizes: Record<string, Record<string, number>> = {};
  const overBudget: unknown[] = [];
  const drifting: unknown[] = [];
  let totalChars = 0;

  for (const r of rows) {
    const name = String(r[0]);
    if (args.agentName && name !== args.agentName) continue;
    const per: Record<string, number> = {};
    let agentTotal = 0;
    SURFACES.forEach((s, i) => {
      const n = Number(r[i + 1]) || 0;
      per[s] = n;
      agentTotal += n;
      if (s in BUDGETS && n > BUDGETS[s]!) {
        overBudget.push({ agent: name, surface: s, chars: n, budget: BUDGETS[s], overBy: n - BUDGETS[s]! });
      }
      const was = baseline?.[name]?.[s];
      if (was && was > 0) {
        const pct = Math.round(((n - was) / was) * 100);
        if (pct >= DRIFT_PCT) drifting.push({ agent: name, surface: s, was, now: n, growthPct: pct, since: baselineAt });
      }
    });
    const md = tailText.get(name);
    if (md !== undefined && per.claudeMd! <= BUDGETS.claudeMd!) {
      const t = tailCutCheck(md, effectiveCap);
      if (t.flagged) {
        overBudget.push({
          agent: name,
          surface: "claudeMd",
          chars: t.jsChars,
          budget: effectiveCap,
          overBy: t.jsChars - effectiveCap,
          reason: "tail-cut risk",
          lastIntactRule: t.lastIntactRule,
          lastRule: t.lastRule,
          // The read passes the response scrubber; a redaction shifts offsets slightly.
          textScrubbed: md.includes("[REDACTED:"),
        });
      }
    }
    if (agentTotal === 0) continue;
    per.__total = agentTotal;
    sizes[name] = per;
    totalChars += agentTotal;
  }

  if (args.setBaseline) {
    await ctx.swarm.kv_set({
      namespace: KV_NS,
      key: KV_KEY,
      value: JSON.stringify({ at: new Date().toISOString(), sizes }),
    });
  }

  const pass = controls.ok && overBudget.length === 0 && drifting.length === 0;
  return {
    pass,
    controls,
    generatedAt: new Date().toISOString(),
    baselineAt,
    budgets: BUDGETS,
    nonInjectedBudgets: NON_INJECTED_BUDGETS,
    injectedSurfaces: Object.keys(BUDGETS),
    heartbeatTaskOnlySurfaces: Object.keys(NON_INJECTED_BUDGETS),
    driftThresholdPct: DRIFT_PCT,
    totals: { agentsMeasured: Object.keys(sizes).length, totalChars },
    sizes,
    overBudget,
    drifting,
    howToRead:
      "FAIL means an injected identity surface is over budget or has grown >=15% since the baseline. The surfaces in injectedSurfaces are prepended to EVERY session of that agent, so their cost is per session; heartbeatTaskOnlySurfaces are not injected into sessions and never count toward overBudget, they are reported for drift only. An overBudget entry with reason 'tail-cut risk' is a claudeMd longer than controls.tailCut.effectiveCap: the session prompt can cut it before 20,000 chars, so rules after lastIntactRule may never reach a session. Remediation is cutting content, never a note inside the file asking it not to grow. After a deliberate prune, re-run with setBaseline:true. Drift needs a baseline: with baselineAt null, drifting is always empty. If controls.ok is false the numbers are void.",
  };
}
