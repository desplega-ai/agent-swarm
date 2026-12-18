import type { ScriptContext } from "swarm-sdk";
import { z } from "zod";

export const argsSchema = z.object({
  warnHours: z.number().optional(),
  runningIdleHours: z.number().optional(),
  test: z.object({ simulateDbFailure: z.number().int().nonnegative().optional() }).optional(),
});

// Ack registry: a known, owned approval lane would otherwise come back as the same finding every
// run, so the suppression lives in KV next to the scan instead of in someone's notes.
// An ack MUST carry an `until` date. An ack that is undated, unparseable, or past its date does
// NOT suppress: the row returns to `stalled` with ackExpired:true, so no suppression is permanent.
const ACK_NS = "stalled-approvals-ack";
const ACK_KEY = "v1";

type Ack = { owner?: string; reason?: string; until?: string; note?: string };

// db_query dialect, read once per run. "sqlite" sends the SQLite SQL unchanged.
const dialectByCtx = new WeakMap<object, Promise<"sqlite" | "postgres">>();
function dbDialect(ctx: any): Promise<"sqlite" | "postgres"> {
  let p = dialectByCtx.get(ctx);
  if (!p) {
    p = (async () => {
      // A failed probe (429 concurrency cap, timeout) is retried; an answered probe with another dialect throws.
      for (let attempt = 0; ; attempt++) {
        let r: any, failure = "";
        try { r = await ctx.swarm.db_query({ sql: "SELECT 1 AS one" } as any); } catch (e: any) { failure = String(e?.message ?? e); }
        const data = r?.data ?? r;
        const d = data?.dialect;
        if (d === "sqlite" || d === "postgres") return d;
        if (!failure && r?.success !== false && Array.isArray(data?.rows)) throw new Error(`db_query dialect unknown: ${String(d)}`);
        if (attempt >= 3) throw new Error(`db_query dialect probe failed: ${(failure || String(data?.message ?? data?.error ?? r?.message ?? d)).slice(0, 200)}`);
        await new Promise((ok) => setTimeout(ok, 500 * (attempt + 1)));
      }
    })();
    p.catch(() => dialectByCtx.delete(ctx));
    dialectByCtx.set(ctx, p);
  }
  return p;
}

export default async function (args: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const warnHours = args?.warnHours ?? 6;
  const runningIdleHours = args?.runningIdleHours ?? 2;

  // Retry transient DB reads twice; never turn a failed read into a finding.
  let simulatedFailures = args?.test?.simulateDbFailure ?? 0;
  const q = async (sql: string, params?: unknown[]): Promise<any[]> => {
    for (let attempt = 0; ; attempt++) {
      let r: any;
      try {
        r = simulatedFailures > 0
          ? (simulatedFailures--, { success: false, status: 429, data: { error: "db_query_concurrency_cap" } })
          : await ctx.swarm.db_query({ sql, params });
      } catch (error: any) {
        r = { success: false, status: error?.status, message: error?.message ?? String(error) };
      }
      const rows = r?.data?.rows ?? r?.rows;
      if (r?.success !== false && r?.data?.success !== false && Array.isArray(rows)) return rows;
      const status = r?.status ?? r?.data?.status ?? "";
      const message = r?.data?.error ?? r?.message ?? r?.data?.message ?? r?.error ?? "missing rows array";
      const failure = "db_query failed: " + status + " " + message;
      const transient = Number(status) === 429 || [502, 503, 504].includes(Number(status))
        || /concurren|429|retry shortly|ECONNRESET|socket hang up|\b50[234]\b/i.test(failure);
      if (attempt >= 2 || !transient) throw new Error(failure);
      await new Promise((resolve) => setTimeout(resolve, 300 + Math.floor(Math.random() * 501)));
    }
  };

  // A 'waiting' run is parked on a human gate (unified-hitl / approval node).
  // A 'running' run idle for hours is a stalled engine leg. Neither is 'failed',
  // so neither appears in ANY failure-rate, latency, or non-invocation audit.
  const dialect = await dbDialect(ctx);
  const rows = await q(dialect === "sqlite" ? `
    SELECT r.id, COALESCE(w.name,'(unknown workflow)') wf, r.status,
           substr(r.startedAt,1,19)     started,
           substr(r.lastUpdatedAt,1,19) lastUpdated,
           ROUND((julianday('now') - julianday(r.lastUpdatedAt)) * 24, 1) idleHrs,
           ROUND((julianday('now') - julianday(r.startedAt)) * 24, 1)     ageHrs,
           (SELECT ROUND((julianday('now') - julianday(MIN(a.createdAt))) * 24, 1)
              FROM approval_requests a WHERE a.workflowRunId = r.id AND a.status = 'pending') approvalAgeHrs
    FROM workflow_runs r
    LEFT JOIN workflows w ON w.id = r.workflowId
    WHERE r.status IN ('waiting','running')
    ORDER BY r.lastUpdatedAt ASC
    LIMIT 100
  ` : `
    SELECT r.id, COALESCE(w.name,'(unknown workflow)') wf, r.status,
           to_char(r."startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') started,
           substr(r."lastUpdatedAt",1,19) "lastUpdated",
           ROUND((extract(epoch FROM now() - (r."lastUpdatedAt"::timestamp AT TIME ZONE 'UTC')) / 3600.0)::numeric, 1)::float8 "idleHrs",
           ROUND((extract(epoch FROM now() - r."startedAt") / 3600.0)::numeric, 1)::float8 "ageHrs",
           (SELECT ROUND((extract(epoch FROM now() - MIN(a."createdAt")) / 3600.0)::numeric, 1)::float8
              FROM approval_requests a WHERE a."workflowRunId" = r.id AND a.status = 'pending') "approvalAgeHrs"
    FROM workflow_runs r
    LEFT JOIN workflows w ON w.id = r."workflowId"
    WHERE r.status IN ('waiting','running')
    ORDER BY r."lastUpdatedAt" ASC
    LIMIT 100
  `);

  const toObj = (x: any) =>
    Array.isArray(x)
      ? { id: x[0], wf: x[1], status: x[2], started: x[3], lastUpdated: x[4], idleHrs: x[5], ageHrs: x[6], approvalAgeHrs: x[7] }
      : x;

  const all = rows.map(toObj);
  const waiting = all.filter((r) => r.status === "waiting");
  const running = all.filter((r) => r.status === "running");
  // The engine parks every async step (agent task, wait, approval) as `waiting`, so the run's own age
  // says nothing about a human gate. A waiting run is an approval stall only by its oldest PENDING
  // approval_requests row, measured from that request's createdAt.
  const onApproval = waiting.filter((r) => r.approvalAgeHrs != null);

  // Load the ack registry. FAIL OPEN: a broken KV read must never silently suppress a
  // real stall, so on any error the registry is empty and everything reports as before.
  // A missing key is an empty registry, not a failure.
  let acks: Record<string, Ack> = {};
  let ackLoadOk = false;
  let ackLoadError: string | null = null;
  try {
    const raw: any = await ctx.swarm.kv_getOrNull({ namespace: ACK_NS, key: ACK_KEY });
    const v = raw?.data?.value ?? raw?.value ?? null;
    const parsed = typeof v === "string" ? JSON.parse(v) : v;
    if (parsed && typeof parsed === "object") acks = parsed as Record<string, Ack>;
    ackLoadOk = true;
  } catch (e) {
    ackLoadError = String(e);
    acks = {};
    ackLoadOk = false;
  }

  const nowMs = Date.now();
  const ackExpiryMs = (a: Ack): number => {
    if (!a?.until || typeof a.until !== "string") return NaN;
    const iso = a.until.length <= 10 ? `${a.until}T23:59:59Z` : a.until;
    return Date.parse(iso);
  };
  const ackFor = (wf: string): { ack: Ack; expired: boolean } | null => {
    const a = acks[wf];
    if (!a) return null;
    const until = ackExpiryMs(a);
    // Unparseable or absent `until` => treated as EXPIRED => does not suppress.
    if (!Number.isFinite(until)) return { ack: a, expired: true };
    return { ack: a, expired: until < nowMs };
  };

  const candidates = [
    ...onApproval.filter((r) => Number(r.approvalAgeHrs) >= warnHours),
    ...running.filter((r) => Number(r.idleHrs) >= runningIdleHours),
  ].sort((a, b) => Number(b.approvalAgeHrs ?? b.idleHrs) - Number(a.approvalAgeHrs ?? a.idleHrs));

  const stalled: any[] = [];
  const acknowledged: any[] = [];
  for (const r of candidates) {
    const hit = ackFor(r.wf);
    if (hit && !hit.expired) acknowledged.push({ ...r, ack: hit.ack });
    else if (hit && hit.expired) stalled.push({ ...r, ackExpired: true, ack: hit.ack });
    else stalled.push(r);
  }

  // Controls: the instrument must be able to fire, and only on what we meant.
  const posRows = await q(dialect === "sqlite" ? `SELECT COUNT(*) n FROM workflow_runs` : `SELECT COUNT(*)::int n FROM workflow_runs`);
  const negRows = await q(dialect === "sqlite" ? `SELECT COUNT(*) n FROM workflow_runs WHERE status = 'zzq_never_typed_status_9911'` : `SELECT COUNT(*)::int n FROM workflow_runs WHERE status = 'zzq_never_typed_status_9911'`);
  const cell = (r: any) => (Array.isArray(r) ? r[0] : (r?.n ?? Object.values(r ?? {})[0]));
  const totalRuns = Number(cell(posRows?.[0]) ?? 0);
  const negHits = Number(cell(negRows?.[0]) ?? 0);

  // Ack-side controls: an ack keyed to a workflow name that does not exist suppresses
  // nothing and is dead config — surface it rather than letting it rot.
  const wfNameRows = await q(`SELECT name FROM workflows`);
  const wfNames = new Set(wfNameRows.map((x: any) => (Array.isArray(x) ? x[0] : x?.name)));
  const ackKeys = Object.keys(acks);
  const ackOrphans = ackKeys.filter((k) => !wfNames.has(k));
  const ackExpiredKeys = ackKeys.filter((k) => {
    const u = ackExpiryMs(acks[k]!);
    return !Number.isFinite(u) || u < nowMs;
  });

  return {
    howToRead:
      "A 'waiting' run with a pending approval request (approvalAgeHrs, measured from the request's createdAt) is parked on a human gate and ages toward an auto-reject deadline (typically 168h) with zero failure signal. Escalate any run in `stalled` to the human who owns the approval; do NOT re-trigger the workflow, that duplicates whatever the run publishes. " +
      "`acknowledged` holds runs on a lane whose HITL is known and owned — they are NOT findings and must not be pinged, re-triaged, or re-quoted by hours. " +
      "READ `controls.ackLoadOk` DIRECTLY, never only `controls.ok`: if the ack registry failed to load the scan FAILS OPEN and everything appears in `stalled`, which looks exactly like a real surge. " +
      "An ack with an expired or missing `until` does not suppress; its rows come back in `stalled` with ackExpired:true — that is the forcing function that stops a suppression from becoming permanent. " +
      `Register or renew an ack by writing kv namespace '${ACK_NS}' key '${ACK_KEY}': {"<workflow name>":{"owner","reason","until":"YYYY-MM-DD","note"}}.`,
    thresholds: { warnHours, runningIdleHours },
    counts: {
      waiting: waiting.length,
      waitingOnApproval: onApproval.length,
      running: running.length,
      stalled: stalled.length,
      acknowledged: acknowledged.length,
    },
    stalled,
    acknowledged,
    allWaiting: waiting,
    ackRegistry: acks,
    controls: {
      positiveControlOk: totalRuns > 0,
      totalWorkflowRuns: totalRuns,
      negativeControlHits: negHits,
      ackLoadOk,
      ackLoadError,
      ackKeys: ackKeys.length,
      ackOrphans,
      ackExpiredKeys,
      ok: totalRuns > 0 && negHits === 0 && ackLoadOk,
    },
  };
}
