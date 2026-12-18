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
  days: z.number().optional().describe("Lookback window in days (default 3)."),
  agent: z.string().optional().describe("Optional agent name filter."),
  maxUnclassified: z.number().optional().describe("Max unclassified rows to return verbatim (default 25)."),
});

type FailureClass = { key: string; benign: boolean; needles: string[]; allOf?: string[][] };

// Built-in classes match failure reasons the swarm itself or a model provider writes. First match
// wins, so order matters: infra comes first because a reboot sweep overwrites whatever the reason
// would otherwise have said. benign = correct or transient behaviour, never a worker defect.
const BUILTIN_CLASSES: FailureClass[] = [
  {
    key: "infra",
    benign: true,
    needles: [
      "reboot sweep", "worker session not found", "worker session heartbeat is stale", "spawn failed",
      "session error", "circuit_open", "reconnecting...", "e2big", "out of memory", "\"code\":429",
      "rate limit", "session limit", "weekly limit", "quota", "at capacity", "subscription access",
      "internal server error", "upstream idle timeout", "does not support this model", "no api key found for",
      "openrouter_key_limit",
    ],
  },
  { key: "engine_dedup", benign: true, needles: ["superseded", "cancelled"] },
  { key: "cascade", benign: true, needles: ["blocked dependency"] },
  // An `[auth-error]` the runner treats as transient (refresh-lock timeout, 429/5xx refresh, ...):
  // it never benches the login, so it is not a dead credential. Must precede provider_credential,
  // whose "credential likely revoked" needle also appears in a 429/5xx refresh rejection.
  // shortcut: copy of TRANSIENT_AUTH_ERROR_MARKERS in src/utils/codex-auth-failure.ts (a seed script
  // cannot import repo code); update both together.
  {
    key: "provider_auth_transient",
    benign: true,
    needles: [],
    allOf: [
      "waiting for the refresh lock", "refresh rejected (429", "refresh rejected (5",
      "refresh rejected (unknown status", "out of credits", "no credentials found in config store",
      "not a confirmed auth rejection",
    ].map((m) => ["[auth-error]", m]),
  },
  // A dead model-provider login that a human must renew: an outage, never a win. It sits before
  // every configured class so a configured needle like "validation failed" cannot claim
  // "revalidation failed" rows.
  { key: "provider_credential", benign: false, needles: ["[auth-error]", "refresh_token_expired", "credential likely revoked"] },
  // The engine refused the result over a missing structured-output contract, not a worker defect.
  { key: "output_contract_stop", benign: true, needles: ["structured output required by outputschema"] },
  { key: "tool_loop", benign: false, needles: ["tool-loop", "ping-pong loop"] },
  { key: "content_filter", benign: false, needles: ["flagged for possible", "cybersecurity risk"] },
];

// Swarm-specific classes come from KV, checked after the built-ins in their listed order: how a
// team's agents phrase a correct stop, a lead-gated handback or a refused push is its own.
// Shape: [{ "key": "correct_stop", "benign": true, "needles": ["scope stop"], "allOf": [["fork", "action_required"]] }].
// Needles are lowercase substrings; an allOf group matches when every needle in it is present.
const CONFIG_NS = "failure-taxonomy";
const CONFIG_KEY = "v1/classes";

const NEG_CONTROL = "zzz_neg_control_xyz";

// QA probes fail ON PURPOSE: a task tagged "qa", or a reason carrying EXPECTED-FAILURE. Checked
// LAST, just before unclassified, so a QA row that matches a real class keeps that class.
const QA_PREDICATE_SQL = "((json_valid(t.tags) AND EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value='qa')) OR COALESCE(t.failureReason,'') GLOB '*EXPECTED-FAILURE*')";

function parseClasses(raw: unknown): { classes: FailureClass[]; invalid: string[] } {
  const v = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (v == null) return { classes: [], invalid: [] };
  if (!Array.isArray(v)) return { classes: [], invalid: ["value is not an array"] };
  const classes: FailureClass[] = [];
  const invalid: string[] = [];
  v.forEach((c: any, i: number) => {
    const strings = (a: unknown) => Array.isArray(a) && a.every((n) => typeof n === "string" && n.length > 0);
    const ok =
      c && typeof c.key === "string" && c.key.length > 0 && typeof c.benign === "boolean" &&
      (c.needles === undefined || strings(c.needles)) &&
      (c.allOf === undefined || (Array.isArray(c.allOf) && c.allOf.every((g: unknown) => strings(g) && (g as string[]).length > 0)));
    if (!ok) { invalid.push(`[${i}] ${JSON.stringify(c).slice(0, 120)}`); return; }
    classes.push({
      key: c.key,
      benign: c.benign,
      needles: (c.needles ?? []).map((n: string) => n.toLowerCase()),
      allOf: (c.allOf ?? []).map((g: string[]) => g.map((n) => n.toLowerCase())),
    });
  });
  return { classes, invalid };
}

function classifyWith(classes: FailureClass[], reason: string, isQa = false): { key: string; benign: boolean } {
  const r = (reason || "").toLowerCase();
  for (const c of classes) {
    if (c.needles.some((n) => r.includes(n)) || (c.allOf ?? []).some((g) => g.every((n) => r.includes(n)))) {
      return { key: c.key, benign: c.benign };
    }
  }
  if (isQa) return { key: "qa_probe", benign: true };
  return { key: "unclassified", benign: false };
}

export default async function (args: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  await __initDialect(ctx);
  const days = args?.days ?? 3;
  const maxUnclassified = args?.maxUnclassified ?? 25;
  const agent = args?.agent;
  const agentClause = agent
    ? `AND a.name = '${agent.replace(/'/g, "''")}'`
    : "";

  // Configured classes. FAIL OPEN: a broken read classifies with the built-ins only and voids controls.
  let configured: FailureClass[] = [];
  let configInvalid: string[] = [];
  let configLoadOk = true;
  let configLoadError: string | null = null;
  try {
    const raw: any = await ctx.swarm.kv_getOrNull({ namespace: CONFIG_NS, key: CONFIG_KEY });
    ({ classes: configured, invalid: configInvalid } = parseClasses(raw?.data?.value ?? raw?.value ?? null));
  } catch (e) {
    configLoadOk = false;
    configLoadError = String((e as Error)?.message ?? e).slice(0, 200);
  }
  const CLASSES = [...BUILTIN_CLASSES, ...configured];
  const classify = (reason: string, isQa = false) => classifyWith(CLASSES, reason, isQa);

  // Page through every failed row — db-query caps at 100 rows per call.
  type FRow = { id: string; agent: string; reason: string; finishedAt: string; isQa: number };
  // A missing/errored response is unknown, never evidence of an empty window.
  function readRows(res: any, label: string): { columns: string[]; rows: any[] } {
    const data = res?.data ?? res;
    if (!res || res.success === false || res.isError === true || res.error ||
        (typeof res.status === "number" && res.status >= 400) ||
        !data || data.success === false || data.error ||
        res.truncation?.truncated || data.truncation?.truncated || data.truncated === true ||
        !Object.prototype.hasOwnProperty.call(data, "rows") || !Array.isArray(data.rows) ||
        !Array.isArray(data.columns)) {
      throw new Error(label + ": db_query failed, was truncated, or omitted rows/columns");
    }
    return data;
  }
  type Evidence = { expectedRows: number | null; rowsRead: number; readCompleted: boolean; qaExpectedRows?: number | null };
  const evidence: { now: Evidence; priorWindow: Evidence } = {
    now: { expectedRows: null, rowsRead: 0, readCompleted: false, qaExpectedRows: null },
    priorWindow: { expectedRows: null, rowsRead: 0, readCompleted: false, qaExpectedRows: null },
  };
  const readFailures: string[] = [];
  async function fetchWindow(olderThanDays: number, newerThanDays: number, label: keyof typeof evidence): Promise<FRow[]> {
    const out: FRow[] = [];
    const where = (__pg() ? `FROM agent_tasks t LEFT JOIN agents a ON a.id = t."agentId"
        WHERE t.status='failed'
          AND date_trunc('second', t."createdAt") > date_trunc('second', now() - interval '${olderThanDays} days')
          AND date_trunc('second', t."createdAt") <= date_trunc('second', now() - interval '${newerThanDays} days') ${agentClause}` : `FROM agent_tasks t LEFT JOIN agents a ON a.id = t.agentId
        WHERE t.status='failed'
          AND datetime(t.createdAt) > datetime('now','-${olderThanDays} days')
          AND datetime(t.createdAt) <= datetime('now','-${newerThanDays} days') ${agentClause}`);
    const count = readRows(await ctx.swarm.db_query({
      sql: (__pg() ? `SELECT COUNT(*) AS "expectedRows" ${where}` : `SELECT COUNT(*) AS expectedRows ${where}`),
    }), label + " count");
    const countIndex = count.columns.indexOf("expectedRows");
    const expected = Array.isArray(count.rows[0]) ? count.rows[0][countIndex] : count.rows[0]?.expectedRows;
    if (count.rows.length !== 1 || countIndex < 0 || !Number.isSafeInteger(expected) || expected < 0) {
      throw new Error(label + ": invalid COUNT evidence");
    }
    evidence[label].expectedRows = expected;
    const qaCount = readRows(await ctx.swarm.db_query({
      sql: (__pg() ? `SELECT COUNT(*) AS "qaRows" ${where} AND ((t.tags @> '["qa"]'::jsonb) OR strpos(COALESCE(t."failureReason",''), 'EXPECTED-FAILURE') > 0)` : `SELECT COUNT(*) AS qaRows ${where} AND ${QA_PREDICATE_SQL}`),
    }), label + " qa count");
    const qaIdx = qaCount.columns.indexOf("qaRows");
    const qaN = Array.isArray(qaCount.rows[0]) ? qaCount.rows[0][qaIdx] : qaCount.rows[0]?.qaRows;
    if (!Number.isSafeInteger(qaN)) throw new Error(label + ": invalid QA COUNT evidence");
    evidence[label].qaExpectedRows = qaN;
    for (let offset = 0; offset < 2000; offset += 100) {
      const sql = (__pg() ? `SELECT substr(t.id,1,8) AS id, a.name AS agent,
        COALESCE(t."failureReason",'') AS reason, t."finishedAt" AS "finishedAt",
        CASE WHEN ((t.tags @> '["qa"]'::jsonb) OR strpos(COALESCE(t."failureReason",''), 'EXPECTED-FAILURE') > 0) THEN 1 ELSE 0 END AS "isQa"
        ${where}
        ORDER BY t."finishedAt" DESC NULLS LAST, t.id LIMIT 100 OFFSET ${offset}` : `SELECT substr(t.id,1,8) AS id, a.name AS agent,
        COALESCE(t.failureReason,'') AS reason, t.finishedAt AS finishedAt,
        CASE WHEN ${QA_PREDICATE_SQL} THEN 1 ELSE 0 END AS isQa
        ${where}
        ORDER BY t.finishedAt DESC LIMIT 100 OFFSET ${offset}`);
      const page = readRows(await ctx.swarm.db_query({ sql }), label + " page " + offset);
      if (!["id", "agent", "reason", "finishedAt", "isQa"].every((c) => page.columns.includes(c))) {
        throw new Error(label + ": page omitted required columns");
      }
      for (const rr of page.rows) {
        const row = Array.isArray(rr) ? Object.fromEntries(page.columns.map((c, i) => [c, rr[i]])) : rr;
        if (!row || typeof row.id !== "string" || typeof row.reason !== "string") {
          throw new Error(label + ": malformed task row");
        }
        out.push(row as FRow);
      }
      evidence[label].rowsRead = out.length;
      if (page.rows.length < 100 || out.length >= expected) {
        evidence[label].readCompleted = true;
        break;
      }
    }
    if (!evidence[label].readCompleted || out.length !== expected) {
      readFailures.push(label + ": expected " + expected + " rows, read " + out.length +
        (evidence[label].readCompleted ? "" : " (paging limit reached)"));
    }
    return out;
  }
  let all: FRow[];
  let prior: FRow[];
  try {
    all = await fetchWindow(days, 0, "now");
    prior = await fetchWindow(days * 2, days, "priorWindow");
  } catch (error) {
    // fetchWindow throws on an unknown read; publish the failure beside null counts.
    readFailures.push(error instanceof Error ? error.message : String(error));
    return {
      windowDays: days, agentFilter: agent ?? null,
      controls: { ok: false, expectedRows: evidence.now.expectedRows,
        priorExpectedRows: evidence.priorWindow.expectedRows, evidence, reasons: readFailures },
      warning: "READ FAILED: counts are unknown; do not interpret as zero.",
      totals: null, windowTotals: null, perAgent: null, classTrend: null, unclassifiedRows: null,
    };
  }
  if (readFailures.length) {
    return {
      windowDays: days, agentFilter: agent ?? null,
      controls: { ok: false, expectedRows: evidence.now.expectedRows,
        priorExpectedRows: evidence.priorWindow.expectedRows, evidence, reasons: readFailures },
      warning: "READ EVIDENCE MISMATCH: counts are unverified.",
      totals: null, windowTotals: null, perAgent: null, classTrend: null, unclassifiedRows: null,
    };
  }

  // Positive + negative controls: the instrument must be able to fire, and must NOT fire on a
  // sentinel that cannot exist.
  const posControl = classify("Auto-failed by reboot sweep: worker session not found").key === "infra";
  const negControl = all.filter((r) => (r.reason || "").toLowerCase().includes(NEG_CONTROL)).length;
  // qa_probe controls: evidence = rows flagged isQa equal the independent SQL COUNT; positive =
  // an unmatched reason WITH the qa flag lands in qa_probe; negctl = the same reason WITHOUT the
  // flag stays unclassified (needsTriage), and no untagged live row is ever qa_probe.
  const qaRowsNow = all.filter((r) => Number(r.isQa) === 1);
  const qaProbeRows = all.filter((r) => classify(r.reason, Number(r.isQa) === 1).key === "qa_probe");
  const qaUntaggedLeak = all.filter((r) => Number(r.isQa) !== 1 && classify(r.reason, false).key === "qa_probe").length;
  const qaControls = {
    predicate: (__pg() ? `((t.tags @> '["qa"]'::jsonb) OR strpos(COALESCE(t."failureReason",''), 'EXPECTED-FAILURE') > 0)` : QA_PREDICATE_SQL),
    qaExpectedRows: evidence.now.qaExpectedRows ?? null,
    qaRowsRead: qaRowsNow.length,
    evidenceOk: qaRowsNow.length === evidence.now.qaExpectedRows,
    qaProbeClassified: qaProbeRows.length,
    qaMatchedOtherClass: qaRowsNow.length - qaProbeRows.length,
    positiveOk: classify("amp exited 0 without a result", true).key === "qa_probe",
    negativeUntaggedStaysTriage: classify("amp exited 0 without a result", false).key === "unclassified",
    untaggedLeak: qaUntaggedLeak,
    ok: false,
  };
  qaControls.ok = qaControls.evidenceOk && qaControls.positiveOk && qaControls.negativeUntaggedStaysTriage && qaUntaggedLeak === 0;

  // Config controls: every configured class claims a reason built from its own first needle (or
  // allOf group), unless an earlier class owns that text. Built at runtime, so no live row matches.
  const nonce = String(Date.now());
  const shadowed: string[] = [];
  for (const c of configured) {
    const probe = [...(c.needles.length ? [c.needles[0]!] : (c.allOf?.[0] ?? [])), nonce].join(" ");
    if (classify(probe).key !== c.key) shadowed.push(c.key);
  }
  const configControls = {
    loadOk: configLoadOk,
    loadError: configLoadError,
    configuredClasses: configured.map((c) => c.key),
    invalid: configInvalid,
    // A shadowed class never claims a row: an earlier class owns its probe text.
    shadowed,
    ok: configLoadOk && configInvalid.length === 0,
  };

  const byAgent: Record<string, any> = {};
  const unclassifiedRows: any[] = [];
  for (const row of all) {
    const name = row.agent || "(unknown)";
    byAgent[name] ??= { agent: name, total: 0, benign: 0, needsTriage: 0, breakdown: {} };
    const b = byAgent[name];
    const c = classify(row.reason, Number(row.isQa) === 1);
    b.total += 1;
    b.breakdown[c.key] = (b.breakdown[c.key] || 0) + 1;
    if (c.benign) b.benign += 1;
    else b.needsTriage += 1;
    if (c.key === "unclassified" && unclassifiedRows.length < maxUnclassified) {
      unclassifiedRows.push({ ...row, reason: String(row.reason).slice(0, 220) });
    }
  }

  const perAgent = Object.values(byAgent).sort((a: any, b: any) => b.total - a.total);
  const totals = perAgent.reduce(
    (acc: any, p: any) => ({
      total: acc.total + p.total,
      benign: acc.benign + p.benign,
      needsTriage: acc.needsTriage + p.needsTriage,
    }),
    { total: 0, benign: 0, needsTriage: 0 },
  );

  const countByClass = (rs: FRow[]) => {
    const m: Record<string, number> = {};
    for (const rr of rs) {
      const k = classify(rr.reason, Number(rr.isQa) === 1).key;
      m[k] = (m[k] || 0) + 1;
    }
    return m;
  };
  const curClasses = countByClass(all);
  const priorClasses = countByClass(prior);
  // min-n 5 guard: without it a daily job is one reboot sweep from a bogus 3x.
  // SHARE-NORMALISED, not raw counts. Total failure volume can swing 10x+ window to window,
  // so a raw ratio flags EVERY class and the instrument becomes a false-positive generator. What actually
  // matters is whether a class grew as a SHARE of the window. windowTotals is always
  // returned so the reader can see the normaliser instead of inferring it.
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const classTrend = Object.keys(curClasses)
    .map((k) => {
      const nowN = curClasses[k] ?? 0;
      const beforeN = priorClasses[k] || 0;
      const shareNow = all.length ? nowN / all.length : 0;
      const sharePrior = prior.length ? beforeN / prior.length : 0;
      return {
        class: k,
        now: nowN,
        priorWindow: beforeN,
        sharePct: round2(shareNow * 100),
        priorSharePct: round2(sharePrior * 100),
        shareRatio: sharePrior === 0 ? null : round2(shareNow / sharePrior),
        rawRatio: beforeN === 0 ? null : round2(nowN / beforeN),
        newClass: beforeN === 0,
        // SHARE has a MIRROR failure to the raw ratio it replaced. When total volume COLLAPSES,
        // a class that barely moved reads as a sharp rise purely because the other classes shrank
        // (e.g. 7 -> 12 rows is a 1.7x raw rise but a 3.3x share rise when the window halves).
        volumeConfounded:
          beforeN > 0 && prior.length > 0 &&
          (all.length / prior.length) < 0.7 && (nowN / beforeN) < 2,
      };
    })
    .filter((t) => t.now >= 5 && (t.newClass || (t.shareRatio ?? 0) >= 2))
    .sort((a, b) => b.now - a.now);
  const windowTotals = {
    now: all.length,
    priorWindow: prior.length,
    volumeRatio: prior.length ? round2(all.length / prior.length) : null,
    // classTrend is SHARE-normalised, which leaves the mirror hole: when total volume SURGES and
    // every class rises roughly proportionally, every shareRatio stays ~1 and classTrend comes back
    // [], so a doubling of failures would read like a quiet day. The fix is at the WINDOW level,
    // deliberately not at the class level: do NOT re-enable raw-ratio class flags (see above).
    volumeSurge: prior.length >= 5 && all.length / prior.length >= 2,
  };

  return {
    windowDays: days,
    agentFilter: agent ?? null,
    controls: {
      expectedRows: evidence.now.expectedRows,
      priorExpectedRows: evidence.priorWindow.expectedRows,
      evidence,
      reasons: readFailures,
      positiveControlOk: posControl,
      negativeControlHits: negControl,
      qaProbe: qaControls,
      config: configControls,
      ok: posControl && negControl === 0 && qaControls.ok && configControls.ok,
    },
    warning:
      !posControl || negControl > 0 || !qaControls.ok || !configControls.ok
        ? "CONTROLS FAILED: do not trust these counts."
        : windowTotals.volumeSurge && classTrend.length === 0
        ? `TOTAL FAILURE VOLUME ROSE ${windowTotals.volumeRatio}x (${prior.length} -> ${all.length} rows) WHILE classTrend IS EMPTY. classTrend is share-normalised, so a surge that lifts every class proportionally produces zero class flags — this instrument cannot see it, and an empty classTrend here is NOT evidence that nothing changed. Read windowTotals and the largest perAgent breakdown entry, and name which class absorbed the rise before concluding the window is routine. Most often one infra event (reboot sweep); confirm, never assume.`
        : windowTotals.volumeSurge
        ? `Total failure volume rose ${windowTotals.volumeRatio}x (${prior.length} -> ${all.length} rows). classTrend below is share-normalised and therefore understates a proportional surge — read windowTotals alongside it.`
        : null,
    howToRead:
      "Every class except provider_credential/tool_loop/content_filter/unclassified is CORRECT behaviour (provider_credential = a model-provider login is dead and needs a human re-login: an OUTAGE, never a win) (qa_probe = a QA-tagged or EXPECTED-FAILURE probe failing on purpose): a gate refusing a bad push, a worker stopping on a false premise, and a correctly-escalated lead-gated wall are wins, not failures. Built-in classes only match swarm and provider failure strings; teach the taxonomy your agents' own stop phrasing by writing classes to kv namespace 'failure-taxonomy' key 'v1/classes' ([{key, benign, needles?, allOf?}], checked in order after the built-ins). A needsTriage row with a benign reason is a missing needle, not a worker defect. Triage only `needsTriage`. Never judge an agent from a raw failed count — an agent working gated repos will always top that chart.",
    classTrendHowToRead:
      "classTrend compares each class against the immediately preceding equal-length window (min 5 rows; SHARE ratio>=2x or brand-new — raw counts are NOT used, because total failure volume swings 10x+ between windows and a raw ratio flags every class at once). A BENIGN class here is still worth a look: benign classification is per-row, so a 5x rise in a dismissed class is invisible in `totals` and in every downstream digest. ratio:null + newClass:true means the class did not exist in the prior window. An EMPTY classTrend never means \"volume was flat\" — check windowTotals.volumeSurge, which fires when the whole window doubled and share-normalisation hid it. \u26a0\ufe0f volumeConfounded:true means the share rise is mostly a DENOMINATOR effect - total volume fell >30% while this class's own raw count moved <2x. Read rawRatio and windowTotals, not sharePct, and do NOT dispatch an investigation off the share number alone.",
    classTrend,
    windowTotals,
    totals,
    perAgent,
    unclassifiedRows,
    qaProbeRows: qaProbeRows.map((r) => ({ id: r.id, agent: r.agent, reason: String(r.reason).slice(0, 120) })),
  };
}
