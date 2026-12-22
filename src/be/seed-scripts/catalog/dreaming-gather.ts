import type { ScriptContext } from "swarm-sdk";
import { z } from "zod";

// dreaming-v2 node 1: deterministic last-N-day gather. Spec: agent-fs dreaming-v2/design.md section 2, node 1.
// Never throws: a thrown swarm-script error fails the whole run even under onNodeFailure:"continue".

// Nightly budget the changelog compares cost against (the $25 set at build time).
const BUDGET_USD = 25;
const CAPS = {
  identityOpsTotal: 6,
  identityOpsPerAgent: 1,
  memoryStore: 5,
  // 5 for the lanes that existed before + memoryCorrections, since a confirmed correction is an edit.
  memoryEdit: 15,
  memoryDelete: 10,
  // Memories per night in swarm.memory.corrections (explicit-self rating notes). About 3 new notes a day.
  memoryCorrections: 10,
  skillCreate: 2,
  skillUpdate: 6,
  scriptSpecs: 2,
  scriptBuilds: 2,
};

export const argsSchema = z.object({
  runId: z.string().optional(),
  days: z.number().int().positive().default(1),
  dryRun: z.union([z.boolean(), z.string()]).optional(),
  onlyAgentIds: z.union([z.array(z.string()), z.string()]).optional(),
  minTasks: z.number().int().min(0).default(1),
  digestDate: z.string().optional(), // control runs only; defaults to today (UTC)
  // Override for the daily-blocker-digest schedule id. Unset: resolved by schedule name; none found = digest task state skipped.
  digestScheduleId: z.string().optional(),
  // v3: the one write flag Lead flips (workflow input v3Writes = "on"). Anything else = off. Never on in a dryRun.
  v3Writes: z.unknown().optional(),
  // Assignees (workflow inputs). Empty lead = the swarm's lead (agents.isLead = 1); empty coder or writer = "", which
  // leaves those agent-tasks in the unassigned pool for any worker to claim.
  leadAgentId: z.string().optional(),
  coderAgentId: z.string().optional(),
  writerAgentId: z.string().optional(),
});

const sha = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s ?? ""))))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const rows = (r: any): any[] => {
  const d = r?.data ?? r;
  if (d?.error) throw new Error(String(d.error));
  if (!Array.isArray(d?.rows)) throw new Error("db_query returned no rows array (throttled?)");
  const c: string[] = d?.columns ?? [];
  return d.rows.map((x: any[]) => Object.fromEntries(c.map((k, i) => [k, x[i]])));
};

// Same rule as dream-manual-gather getH2Anchors: H2 lines outside fenced code.
function maskFenced(text: string): string {
  const lines = text.split(/(?<=\n)/);
  const masked = [...lines];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.replace(/\r?\n$/, "").match(/^ {0,3}(`{3,}|~{3,})/);
    if (!m) continue;
    const ch = m[1]![0]!;
    const len = m[1]!.length;
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j]!.replace(/\r?\n$/, "").trim();
      if (t.length >= len && [...t].every((c) => c === ch)) {
        close = j;
        break;
      }
    }
    if (close === -1) continue;
    for (let k = i; k <= close; k++) masked[k] = lines[k]!.replace(/[^\r\n]/g, " ");
    i = close;
  }
  return masked.join("");
}
const h2 = (t: string) =>
  maskFenced(t ?? "")
    .split(/\r?\n/)
    .filter((l) => /^## (?!#)/.test(l));

function joinChunks(parts: string[]): string {
  // Two chunkers exist: markdown-section chunks start with a "# Title > ## Section" breadcrumb line;
  // sliding-window chunks overlap the previous chunk's tail.
  let out = parts[0] ?? "";
  for (const raw of parts.slice(1)) {
    const crumb = raw.match(/^# [^\n]*? > (#{2,6} [^\n]*)/);
    if (crumb) {
      out = `${out.replace(/\s+$/, "")}\n\n${crumb[1]}${raw.slice(crumb[0].length)}`;
      continue;
    }
    let k = 0;
    for (let n = Math.min(out.length, raw.length); n >= 20; n--) {
      if (out.endsWith(raw.slice(0, n))) {
        k = n;
        break;
      }
    }
    out += k ? raw.slice(k) : `\n${raw}`;
  }
  return out;
}
// Bullet lines under any heading that mentions blockers (the digest's verified-blocker list).
function digestBlockers(text: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const l of text.split(/\r?\n/)) {
    if (/^#{2,4} /.test(l)) inBlock = /blocker|verified/i.test(l) && !/resolved/i.test(l);
    else if (inBlock && /^\s*[-*] /.test(l)) out.push(l.trim().slice(0, 300));
  }
  return out;
}

function parseOnly(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string" && x.length > 0);
  if (typeof v === "string" && v.trim().startsWith("[")) {
    try {
      const p = JSON.parse(v);
      if (Array.isArray(p)) return p.filter((x) => typeof x === "string");
    } catch {}
  }
  return [];
}

/** Dreaming step 1: read-only gather of the last day of work, profiles, skills and memory; resolves lead, coder and writer ids. */
export default async function (args: unknown, ctx: ScriptContext) {
  const errors: string[] = [];
  const p = argsSchema.safeParse(args ?? {});
  if (!p.success) return { ok: false, errors: [p.error.message], agents: [], skippedAgents: [], swarm: {} };
  const a = p.data;
  const dryRun = a.dryRun === true || a.dryRun === "true";
  const only = parseOnly(a.onlyAgentIds);
  const generatedAt = new Date().toISOString();
  const windowStart = new Date(Date.now() - a.days * 86400000).toISOString();
  // Time cutoffs are computed here and bound as ISO text: the columns they meet store ISO text on SQLite and
  // timestamptz on Postgres. Placeholders are $n, numbered in order of first appearance (bun:sqlite binds them so).
  const daysAgo = (days: number) => new Date(Date.now() - days * 86400000).toISOString();

  // db_query runs the engine's own dialect and each response states it (absent = "sqlite"). A statement with no
  // portable text carries one text per dialect; before the first response, one `SELECT 1` learns the dialect.
  let dialect: "sqlite" | "postgres" | undefined;
  const send = async (sql: string, params: unknown[]) => {
    const res: any = await ctx.swarm.db_query({ sql, params });
    dialect = (res?.data ?? res)?.dialect === "postgres" ? "postgres" : "sqlite";
    return res;
  };
  type Sql = string | { sqlite: string; postgres: string };
  const q = async (label: string, sql: Sql, params: unknown[] = []): Promise<any[] | null> => {
    try {
      if (typeof sql !== "string" && dialect === undefined) await send("SELECT 1 AS one", []);
      return rows(await send(typeof sql === "string" ? sql : sql[dialect ?? "sqlite"], params));
    } catch (e: any) {
      errors.push(`${label}: ${String(e?.message ?? e).slice(0, 200)}`);
      return null;
    }
  };

  // Self-exclusion: every run of THIS workflow, by durable workflowId (survives renames).
  const SELF = (n: number) =>
    `(SELECT r.id FROM workflow_runs r WHERE r."workflowId" = (SELECT "workflowId" FROM workflow_runs WHERE id = $${n}))`;
  const selfP = [a.runId ?? ""];

  const roster =
    (await q(
      "roster",
      `SELECT id, name, "isLead", "soulMd", "identityMd", "claudeMd", "toolsMd", "heartbeatMd"
       FROM agents WHERE status IN ('idle','busy') AND name NOT LIKE 'ext:%' ORDER BY "isLead" DESC, name`,
    )) ?? [];
  const stats =
    (await q(
      "taskStats",
      `SELECT "agentId", COUNT(*) total, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) completed,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) failed,
         SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) cancelled,
         SUM(CASE WHEN "scheduleId" IS NOT NULL THEN 1 ELSE 0 END) "fromSchedules"
       FROM agent_tasks WHERE "createdAt" > $1
         AND ("workflowRunId" IS NULL OR "workflowRunId" NOT IN ${SELF(2)}) GROUP BY "agentId"`,
      [windowStart, ...selfP],
    )) ?? [];
  const cost =
    (await q(
      "cost",
      `SELECT "agentId", ROUND(CAST(SUM("totalCostUsd") AS numeric), 2) usd FROM session_costs
       WHERE "createdAt" > $1 GROUP BY "agentId"`,
      [windowStart],
    )) ?? [];
  const recent =
    (await q(
      "recent",
      `SELECT * FROM (SELECT t."agentId", t.id, t.status, COALESCE(t.title, substr(t.task,1,160)) title,
         s.name "scheduleName", t."failureReason",
         ROW_NUMBER() OVER (PARTITION BY t."agentId" ORDER BY (t."scheduleId" IS NULL) DESC, t."createdAt" DESC, t.id) rn
       FROM agent_tasks t LEFT JOIN scheduled_tasks s ON s.id = t."scheduleId"
       WHERE t."createdAt" > $1
         AND (t."workflowRunId" IS NULL OR t."workflowRunId" NOT IN ${SELF(2)})) x WHERE rn <= 12
       ORDER BY "agentId" NULLS FIRST, rn`,
      [windowStart, ...selfP],
    )) ?? [];
  const invokes = await q(
    "skillInvokes",
    // events.data is JSON text on SQLite and jsonb on Postgres.
    {
      sqlite: `SELECT "agentId", json_extract(data,'$.skillName') name, COUNT(*) n FROM events
     WHERE event = 'skill.invoke' AND "createdAt" > $1
     GROUP BY "agentId", json_extract(data,'$.skillName')
     ORDER BY "agentId" NULLS FIRST, name NULLS FIRST`,
      postgres: `SELECT "agentId", data->>'skillName' AS name, COUNT(*) n FROM events
     WHERE event = 'skill.invoke' AND "createdAt" > $1
     GROUP BY "agentId", data->>'skillName'
     ORDER BY "agentId" NULLS FIRST, name NULLS FIRST`,
    },
    [windowStart],
  );
  const installed =
    (await q(
      "installedSkills",
      `SELECT "agentId", COUNT(*) n FROM agent_skills WHERE "isActive" = true GROUP BY "agentId"`,
    )) ?? [];
  const NOT_EXT = (alias = "") => `substr(COALESCE(${alias}"agentId", ''), 1, 10) <> 'extension:'`;
  const mems =
    (await q(
      "memoriesWritten",
      // tags is JSON text on SQLite (GLOB is case-sensitive) and jsonb on Postgres (its text form keeps "dreaming-v2").
      {
        sqlite: `SELECT * FROM (SELECT "agentId", id, name, scope,
         ROW_NUMBER() OVER (PARTITION BY "agentId" ORDER BY "createdAt" DESC, id) rn
       FROM agent_memory WHERE source = 'manual' AND "createdAt" > $1
         AND COALESCE("chunkIndex", 0) = 0
         AND ${NOT_EXT()}
         AND (tags IS NULL OR tags NOT GLOB '*"dreaming-v2"*')) x WHERE rn <= 10
       ORDER BY "agentId" NULLS FIRST, rn`,
        postgres: `SELECT * FROM (SELECT "agentId", id, name, scope,
         ROW_NUMBER() OVER (PARTITION BY "agentId" ORDER BY "createdAt" DESC, id) rn
       FROM agent_memory WHERE source = 'manual' AND "createdAt" > $1
         AND COALESCE("chunkIndex", 0) = 0
         AND ${NOT_EXT()}
         AND (tags IS NULL OR strpos(CAST(tags AS text), '"dreaming-v2"') = 0)) x WHERE rn <= 10
       ORDER BY "agentId" NULLS FIRST, rn`,
      },
      [windowStart],
    )) ?? [];

  const agents: any[] = [];
  const skippedAgents: any[] = [];
  for (const r of roster) {
    if (only.length && !only.includes(r.id)) {
      skippedAgents.push({ id: r.id, name: r.name, reason: "not-in-onlyAgentIds" });
      continue;
    }
    const s = stats.find((x: any) => x.agentId === r.id);
    if (!s || Number(s.total) < a.minTasks) {
      skippedAgents.push({ id: r.id, name: r.name, reason: "no-activity" });
      continue;
    }
    const files: Record<string, string> = {
      SOUL: r.soulMd ?? "",
      IDENTITY: r.identityMd ?? "",
      CLAUDE: r.claudeMd ?? "",
      TOOLS: r.toolsMd ?? "",
      HEARTBEAT: r.isLead ? (r.heartbeatMd ?? "") : "",
    };
    const profileSha256: Record<string, string> = {};
    const h2Anchors: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(files)) {
      profileSha256[k] = await sha(v);
      h2Anchors[k] = h2(v);
    }
    agents.push({
      id: r.id,
      name: r.name,
      isLead: !!r.isLead,
      evidence: {
        tasks: {
          total: Number(s.total),
          completed: Number(s.completed ?? 0),
          failed: Number(s.failed ?? 0),
          cancelled: Number(s.cancelled ?? 0),
          fromSchedules: Number(s.fromSchedules ?? 0),
          costUsd: Number(cost.find((c: any) => c.agentId === r.id)?.usd ?? 0),
        },
        recent: recent
          .filter((x: any) => x.agentId === r.id)
          .map((x: any) => ({
            id: x.id,
            status: x.status,
            title: String(x.title ?? "").slice(0, 160),
            scheduleName: x.scheduleName ?? null,
            failureReason: x.failureReason ? String(x.failureReason).slice(0, 200) : null,
          })),
        skillInvokes: invokes
          ? invokes.filter((x: any) => x.agentId === r.id).map((x: any) => ({ name: x.name, n: Number(x.n) }))
          : null,
        installedSkillCount: Number(installed.find((x: any) => x.agentId === r.id)?.n ?? 0),
        memoriesWritten: mems
          .filter((x: any) => x.agentId === r.id)
          .map((x: any) => ({ id: x.id, name: x.name, scope: x.scope })),
        profileSizes: {
          soul: files.SOUL!.length,
          identity: files.IDENTITY!.length,
          claude: files.CLAUDE!.length,
          tools: files.TOOLS!.length,
          heartbeat: files.HEARTBEAT!.length,
        },
        profileSha256,
        h2Anchors,
      },
    });
  }

  // Blocker digest: today's memory by exact name (never memory-search), all chunks, de-overlapped.
  const today = a.digestDate ?? generatedAt.slice(0, 10);
  const digestName = `daily-blocker-digest-${today}`;
  let blockerDigest: any = { state: "missing", name: digestName, createdAt: null, chunks: 0, blockers: [], text: null, taskState: null };
  const dm = await q(
    "blockerDigestMemory",
    `SELECT id, content, "chunkIndex", "createdAt" FROM agent_memory WHERE name = $1 AND ${NOT_EXT()} ORDER BY "createdAt" DESC, "chunkIndex" ASC NULLS FIRST LIMIT 40`,
    [digestName],
  );
  // The digest is the seeded daily-blocker-digest schedule; resolve it by name unless an id override is passed.
  const DIGEST = (a.digestScheduleId ?? "").trim() ||
    String((await q("digestSchedule", `SELECT id FROM scheduled_tasks WHERE name = $1 ORDER BY "createdAt" ASC, id LIMIT 1`, ["daily-blocker-digest"]))?.[0]?.id ?? "");
  const dt = !DIGEST ? [] : await q(
    "blockerDigestTask",
    `SELECT id, status, "finishedAt" FROM agent_tasks WHERE "scheduleId" = $1 AND "createdAt" > $2
     ORDER BY "createdAt" DESC, id LIMIT 1`,
    [DIGEST, daysAgo(1)],
  );
  const taskState = dt?.[0] ? { taskId: dt[0].id, status: dt[0].status, finishedAt: dt[0].finishedAt ?? null } : null;
  if (dm?.length) {
    // Keep only the newest document if the name was stored twice.
    const newest = String(dm[0].createdAt).slice(0, 16);
    const doc = dm.filter((r: any) => String(r.createdAt).slice(0, 16) === newest).sort((x: any, y: any) => Number(x.chunkIndex) - Number(y.chunkIndex));
    const text = joinChunks(doc.map((r: any) => String(r.content ?? "")));
    blockerDigest = {
      state: "present",
      name: digestName,
      createdAt: doc[0].createdAt,
      chunks: doc.length,
      blockers: digestBlockers(text).slice(0, 40),
      text: text.slice(0, 8000),
      taskState,
    };
  } else {
    blockerDigest.state = taskState && (taskState.status === "in_progress" || taskState.status === "pending") ? "late" : "missing";
    blockerDigest.taskState = taskState;
  }

  // Night number + workflow changes since the previous real run (KV snapshot, else workflow_versions).
  // A real run is any non-dry run of this workflow: the seeded daily schedule fires trigger-workflow, which records
  // triggerType 'manual', so filtering on triggerType would never find a previous night. Dry = the same rule as `dryRun` above.
  let night: any = { number: null, previousRunId: null };
  let workflowChanges: any = { base: "none", baseRef: null, added: [], removed: [], changed: [] };
  let workflowSnapshot: Record<string, string> = {};
  try {
    const me = await q("selfRun", `SELECT "workflowId", "startedAt", "triggerType" FROM workflow_runs WHERE id = $1`, [a.runId ?? ""]);
    const wfId = me?.[0]?.workflowId ?? null;
    if (wfId) {
      const prev = await q(
        "prevRuns",
        // triggerData is JSON text on SQLite and jsonb on Postgres. Dry = dryRun is true or "true".
        {
          sqlite: `SELECT id, "startedAt" FROM workflow_runs WHERE "workflowId" = $1 AND id != $2
           AND "startedAt" < $3
           AND COALESCE(CASE WHEN json_valid("triggerData") THEN json_type("triggerData", '$.dryRun') = 'true'
             OR json_extract("triggerData", '$.dryRun') = 'true' END, 0) = 0
         ORDER BY "startedAt" DESC, id DESC`,
          postgres: `SELECT id, "startedAt" FROM workflow_runs WHERE "workflowId" = $1 AND id != $2
           AND "startedAt" < $3
           AND NOT COALESCE("triggerData"->'dryRun' = 'true'::jsonb OR "triggerData"->'dryRun' = '"true"'::jsonb, false)
         ORDER BY "startedAt" DESC, id DESC`,
        },
        [wfId, a.runId ?? "", me?.[0]?.startedAt],
      );
      night = { number: (prev?.length ?? 0) + 1, previousRunId: prev?.[0]?.id ?? null, previousStartedAt: prev?.[0]?.startedAt ?? null };
      const cur = await q("workflowDef", `SELECT definition FROM workflows WHERE id = $1`, [wfId]);
      const nodesOf = (d: any): any[] => (Array.isArray(d?.definition?.nodes) ? d.definition.nodes : Array.isArray(d?.nodes) ? d.nodes : []);
      const hashNodes = async (nodes: any[]) => {
        const m: Record<string, string> = {};
        for (const n of nodes) m[String(n.id)] = (await sha(JSON.stringify(n))).slice(0, 16);
        return m;
      };
      workflowSnapshot = await hashNodes(nodesOf({ definition: JSON.parse(cur?.[0]?.definition ?? "{}") }));
      let base: Record<string, string> | null = null;
      const snap: any = await ctx.swarm.kv_getOrNull({ namespace: "dreaming-v2", key: "wf-snapshot" }).catch(() => null);
      if (snap?.value?.nodes) {
        base = snap.value.nodes;
        workflowChanges.base = "kv";
        workflowChanges.baseRef = snap.value.runId ?? null;
      } else if (night.previousStartedAt) {
        const v = await q(
          "workflowVersionAtPrevRun",
          // workflow_versions.createdAt holds both the ISO and the space format: compare as times on both engines.
          {
            sqlite: `SELECT version, snapshot FROM workflow_versions WHERE "workflowId" = $1 AND julianday("createdAt") > julianday($2) ORDER BY version ASC LIMIT 1`,
            postgres: `SELECT version, snapshot FROM workflow_versions WHERE "workflowId" = $1 AND CAST("createdAt" AS timestamptz) > CAST($2 AS timestamptz) ORDER BY version ASC LIMIT 1`,
          },
          [wfId, night.previousStartedAt],
        );
        workflowChanges.base = "workflow_versions";
        if (v?.length) {
          base = await hashNodes(nodesOf(JSON.parse(v[0].snapshot ?? "{}")));
          workflowChanges.baseRef = `version ${v[0].version}`;
        } else {
          base = workflowSnapshot;
          workflowChanges.baseRef = "no version since previous run";
        }
      }
      if (base) {
        workflowChanges.added = Object.keys(workflowSnapshot).filter((k) => !(k in base!));
        workflowChanges.removed = Object.keys(base).filter((k) => !(k in workflowSnapshot));
        workflowChanges.changed = Object.keys(workflowSnapshot).filter((k) => k in base! && base![k] !== workflowSnapshot[k]);
      }
    }
  } catch (e: any) {
    errors.push(`workflowChanges: ${String(e?.message ?? e).slice(0, 200)}`);
  }

  // Audits: tonight's `audits#<name>` foreach item output, else the latest completed script_runs.output
  // per script. Never nest ctx.swarm.script_run: the workflow runs the audits before gather.
  const audit = async (name: string, pick: (o: any) => any) => {
    const step = a.runId
      ? await q(
          `${name}-step`,
          `SELECT output FROM workflow_run_steps WHERE "runId" = $1 AND "nodeId" = $2 AND status = 'completed'
           ORDER BY "startedAt" DESC LIMIT 1`,
          [a.runId, `audits#${name}`],
        )
      : null;
    try {
      const o = step?.length ? JSON.parse(step[0].output) : null;
      // A failed item (collect-outcomes) is not `completed`: fall back to the cache.
      if (o?.exitCode === 0 && o.result != null) return { source: "run", ageMinutes: 0, ...pick(o.result) };
    } catch {
      // unparsable step output: fall back to the cache
    }
    const c = await q(
      `${name}-latest`,
      // script_runs.startedAt holds both the ISO and the space format (text on both engines).
      // A workflow node's own script_runs row carries no output, so it never shadows a real one.
      {
        sqlite: `SELECT output, ROUND((julianday('now') - julianday("startedAt")) * 1440) "ageMinutes"
       FROM script_runs WHERE "scriptName" = $1 AND status = 'completed' AND output IS NOT NULL ORDER BY "startedAt" DESC LIMIT 1`,
        postgres: `SELECT output, ROUND(CAST(EXTRACT(EPOCH FROM statement_timestamp() - CAST("startedAt" AS timestamptz)) / 60 AS numeric)) "ageMinutes"
       FROM script_runs WHERE "scriptName" = $1 AND status = 'completed' AND output IS NOT NULL ORDER BY "startedAt" DESC LIMIT 1`,
      },
      [name],
    );
    if (!c?.length) return { source: "missing" };
    const age = Number(c[0].ageMinutes);
    try {
      const o = JSON.parse(c[0].output);
      const r = o?.result ?? o;
      return { source: age > 180 ? "stale" : "cached", ageMinutes: age, ...pick(r) };
    } catch {
      return { source: "unparsable", ageMinutes: age };
    }
  };
  const audits = {
    failureTaxonomy: await audit("failure-taxonomy", (r) => ({
      warning: r?.warning ?? null,
      windowTotals: r?.windowTotals ?? null,
      totals: r?.totals ?? null,
      perAgent: r?.perAgent ?? null,
      controlsOk: r?.controls?.ok ?? null,
    })),
    latency: await audit("script-latency-headroom", (r) => ({
      persistent: (r?.regressedAfterChange ?? []).filter((x: any) => x?.persistence === "persistent"),
      regressionComparableOk: r?.controls?.regressionComparableOk ?? null,
    })),
    storms: await audit("script-storm-scan", (r) => ({
      stormCount: r?.stormCount ?? null,
      storms: (r?.storms ?? []).slice(0, 10),
      controlsOk: r?.controls?.ok ?? null,
    })),
    stalledApprovals: await audit("stalled-approvals-scan", (r) => ({
      counts: r?.counts ?? null,
      stalled: (r?.stalled ?? []).slice(0, 10),
      controlsOk: r?.controls?.ok ?? null,
    })),
    silentGates: await audit("workflow-silent-gate-scan", (r) => ({
      silent: (r?.silent ?? []).slice(0, 10),
      controlsOk: r?.controls?.ok ?? null,
    })),
    contextBudget: await audit("context-budget-gate", (r) => ({
      pass: r?.pass ?? null,
      overBudget: r?.overBudget ?? [],
      drifting: r?.drifting ?? [],
      controlsOk: r?.controls?.ok ?? null,
    })),
  };

  // Skills: catalog counts, 7d usage, 14d never-invoked (enabled only).
  const sk = await q("skillCounts", `SELECT COUNT(*) total, SUM(CASE WHEN "isEnabled" = true THEN 1 ELSE 0 END) enabled,
       SUM(CASE WHEN "systemDefault" = true THEN 1 ELSE 0 END) "systemDefault" FROM skills`);
  const inv7 = await q(
    "skillInvoked7d",
    {
      sqlite: `SELECT json_extract(data,'$.skillName') name, COUNT(*) n FROM events
     WHERE event = 'skill.invoke' AND "createdAt" > $1
     GROUP BY json_extract(data,'$.skillName') ORDER BY n DESC, name ASC NULLS FIRST LIMIT 60`,
      postgres: `SELECT data->>'skillName' AS name, COUNT(*) n FROM events
     WHERE event = 'skill.invoke' AND "createdAt" > $1
     GROUP BY data->>'skillName' ORDER BY n DESC, name ASC NULLS FIRST LIMIT 60`,
    },
    [daysAgo(7)],
  );
  const never14 = await q(
    "skillNeverInvoked14d",
    {
      sqlite: `SELECT id, name, scope, "systemDefault" FROM skills WHERE "isEnabled" = true AND name NOT IN (
       SELECT DISTINCT json_extract(data,'$.skillName') FROM events
       WHERE event = 'skill.invoke' AND "createdAt" > $1
         AND json_extract(data,'$.skillName') IS NOT NULL)
     ORDER BY name, id LIMIT 40`,
      postgres: `SELECT id, name, scope, "systemDefault" FROM skills WHERE "isEnabled" = true AND name NOT IN (
       SELECT DISTINCT data->>'skillName' FROM events
       WHERE event = 'skill.invoke' AND "createdAt" > $1
         AND data->>'skillName' IS NOT NULL)
     ORDER BY name, id LIMIT 40`,
    },
    [daysAgo(14)],
  );
  const skills = {
    total: Number(sk?.[0]?.total ?? 0),
    enabled: Number(sk?.[0]?.enabled ?? 0),
    systemDefault: Number(sk?.[0]?.systemDefault ?? 0),
    invoked7d: (inv7 ?? []).map((x: any) => ({ name: x.name, n: Number(x.n) })),
    neverInvoked14d: (never14 ?? []).map((x: any) => ({
      id: x.id,
      name: x.name,
      scope: x.scope,
      systemDefault: !!x.systemDefault,
    })),
  };

  // Memory candidates: manual rows only (excluding private extension memories).
  const dups = await q(
    "memExactDuplicates",
    {
      sqlite: `SELECT "contentHash", group_concat(id, '|' ORDER BY "createdAt", id) ids,
       group_concat(name, '|' ORDER BY "createdAt", id) names
     FROM agent_memory WHERE source = 'manual' AND "contentHash" IS NOT NULL AND ${NOT_EXT()}
     GROUP BY "contentHash"
     HAVING COUNT(*) > 1 AND MAX(COALESCE("totalChunks", 1)) = 1
     ORDER BY "contentHash" LIMIT 20`,
      postgres: `SELECT "contentHash", string_agg(id, '|' ORDER BY "createdAt", id) ids,
       string_agg(name, '|' ORDER BY "createdAt", id) names
     FROM agent_memory WHERE source = 'manual' AND "contentHash" IS NOT NULL AND ${NOT_EXT()}
     GROUP BY "contentHash"
     HAVING COUNT(*) > 1 AND MAX(COALESCE("totalChunks", 1)) = 1
     ORDER BY "contentHash" LIMIT 20`,
    },
  );
  const unhelpful = await q(
    "memUnhelpful",
    `SELECT id, name, scope, alpha, beta, "accessCount" FROM agent_memory
     WHERE source = 'manual' AND ${NOT_EXT()} AND beta > alpha + 3 AND "accessCount" >= 5
     ORDER BY (beta - alpha) DESC, id LIMIT 20`,
  );
  const badKeys = await q(
    "memBadKeys",
    {
      sqlite: `SELECT id, name FROM agent_memory WHERE source = 'manual' AND ${NOT_EXT()}
       AND "createdAt" > $1
       AND instr(name, char(10)) > 0 ORDER BY "createdAt", id LIMIT 20`,
      postgres: `SELECT id, name FROM agent_memory WHERE source = 'manual' AND ${NOT_EXT()}
       AND "createdAt" > $1
       AND strpos(name, chr(10)) > 0 ORDER BY "createdAt", id LIMIT 20`,
    },
    // v6 (2026-10-12): dropped `length(name) > 90`. A name is a title (server max 200) and the only rename
    // path is store-new + delete-old, which loses the id, rating, access count and /longterm key; 617 manual
    // memories had long titles. A newline in a name is the real defect.
    [windowStart],
  );
  // Correction queue: explicit-self ratings whose note says a manual memory is wrong or stale. One item per memory,
  // oldest unhandled note first. Handled = the memory has a version newer than the rating (edited), or a non-dry
  // synthesis already ruled on the rating: a rejected[] item from "swarm.memory.corrections" naming "rating:<id>"
  // with a non-cap reason, or a propose action whose evidence cites "rating:<id>". Cap overflow and edits apply
  // refused leave no marker, so they come back the next night.
  // A rating on a later chunk counts for its document: it maps to chunk 0 by the same match dreaming-apply uses
  // (name, agent, chunk count, write minute). A single-chunk body is sent whole, since synthesis may replace it;
  // one longer than CORR_SINGLE_MAX is held out of the queue (counted in `oversize`) instead of being truncated.
  // A body the egress scrubber rewrote is held out too (counted in `scrubbed`): synthesis could copy its
  // "[REDACTED:<key>]" marker into a replace, and apply's scrubberGuard credits markers in the op content, so the
  // original text would be lost. SQL length() is a number, so the scrubber leaves it alone; a changed code-point
  // count catches a rewrite even when no marker text survives.
  const CORR_SINGLE_MAX = 8000;
  const scrubbedRead = (text: string, rawLen: unknown) =>
    text.includes("[REDACTED") || [...text].length !== Number(rawLen ?? 0);
  const corrWf = await q(
    "correctionsWorkflow",
    `SELECT COALESCE((SELECT "workflowId" FROM workflow_runs WHERE id = $1),
       (SELECT id FROM workflows WHERE name = 'dreaming' ORDER BY "createdAt" ASC, id LIMIT 1)) wf`,
    [a.runId ?? ""],
  );
  // The scrubber rewrites a body after the query returns, so a held-out memory is only known here. Page by
  // excluding every memory already read: a run of scrubbed or held memories at the head of the queue can no
  // longer fill the window and starve the clean corrections behind it night after night.
  const corrPage = (seen: string[]) => q(
    "memCorrections",
    // JSON text on SQLite (json_each, json_extract), jsonb on Postgres: one text per dialect. The Postgres text
    // reads a malformed taskOutput string as no output, where SQLite fails the query.
    {
      sqlite: `WITH syn AS MATERIALIZED (
       SELECT json_extract(s.output, '$.taskOutput') o FROM workflow_run_steps s JOIN workflow_runs r ON r.id = s.runId
       WHERE r.workflowId = $1 AND s.nodeId = 'synthesize' AND s.runId <> $2 AND json_valid(s.output)
         AND COALESCE(CASE WHEN json_valid(r.triggerData) THEN json_type(r.triggerData, '$.dryRun') = 'true'
           OR json_extract(r.triggerData, '$.dryRun') = 'true' END, 0) = 0),
     handled AS MATERIALIZED (
       SELECT json_extract(j.value, '$.item') ref FROM syn, json_each(syn.o, '$.rejected') j
       WHERE j.type = 'object' AND json_extract(j.value, '$.from') = 'swarm.memory.corrections'
         AND COALESCE(json_extract(j.value, '$.reason'), '') NOT GLOB 'cap*'
       UNION
       SELECT e.value FROM syn, json_each(syn.o, '$.actions') x, json_each(x.value, '$.evidence') e
       WHERE x.type = 'object' AND json_extract(x.value, '$.tier') = 'propose' AND e.type = 'text' AND e.value GLOB 'rating:*'),
     rated AS MATERIALIZED (
       SELECT r.id ratingId, r.memoryId ratedId, r.taskId, r.signal, r.reasoning, r.createdAt ratedAt,
         CASE WHEN COALESCE(c.chunkIndex, 0) = 0 THEN c.id ELSE (
           SELECT h.id FROM agent_memory h WHERE h.name = c.name AND h.agentId IS c.agentId AND h.source = 'manual'
             AND COALESCE(h.chunkIndex, 0) = 0 AND COALESCE(h.totalChunks, 1) = COALESCE(c.totalChunks, 1)
             AND substr(h.createdAt, 1, 16) = substr(c.createdAt, 1, 16) ORDER BY h.createdAt, h.id LIMIT 1) END docId
       FROM memory_rating r JOIN agent_memory c ON c.id = r.memoryId
       WHERE r.source = 'explicit-self' AND r.signal < 0 AND length(trim(COALESCE(r.reasoning, ''))) > 0
         AND c.source = 'manual' AND ${NOT_EXT("c.")}),
     q AS MATERIALIZED (
       SELECT r.ratingId, r.docId memoryId, r.ratedId, r.taskId, r.signal, r.reasoning, r.ratedAt,
         m.name, m.agentId, m.scope, m.version, m.alpha, m.beta, m.createdAt memCreatedAt, m.content, length(m.content) rawLen,
         COALESCE(m.totalChunks, 1) totalChunks,
         (COALESCE(m.totalChunks, 1) = 1 AND length(m.content) > $3) big,
         ROW_NUMBER() OVER (PARTITION BY r.docId ORDER BY r.ratedAt DESC, r.ratingId) rn,
         MIN(r.ratedAt) OVER (PARTITION BY r.docId) firstAt
       FROM rated r JOIN agent_memory m ON m.id = r.docId
       WHERE ${NOT_EXT("m.")} AND julianday(r.ratedAt) > julianday(COALESCE(
           (SELECT MAX(v.createdAt) FROM agent_memory_version v WHERE v.memory_id = m.id), m.createdAt))
         AND ('rating:' || r.ratingId) NOT IN (SELECT ref FROM handled WHERE ref IS NOT NULL))
     -- The counts row survives an empty pick (memoryId NULL), so oversize-only backlogs still report.
     SELECT f.*, s.backlog, s.oversize
     FROM (SELECT COUNT(DISTINCT memoryId) backlog, COUNT(DISTINCT CASE WHEN big THEN memoryId END) oversize FROM q) s
     LEFT JOIN (SELECT * FROM q WHERE rn <= 3 AND memoryId IN (
       SELECT memoryId FROM q WHERE rn = 1 AND NOT big
         AND memoryId NOT IN (SELECT value FROM json_each($4)) ORDER BY firstAt ASC, memoryId LIMIT $5)) f ON 1
     ORDER BY f.firstAt ASC, f.memoryId, f.rn`,
      postgres: `WITH syn AS MATERIALIZED (
       SELECT CASE WHEN jsonb_typeof(t.o) <> 'string' THEN t.o WHEN (t.o #>> '{}') IS JSON THEN CAST(t.o #>> '{}' AS jsonb) END o
       FROM (SELECT (CASE WHEN s.output IS JSON THEN CAST(s.output AS jsonb) END)->'taskOutput' o
         FROM workflow_run_steps s JOIN workflow_runs r ON r.id = s."runId"
         WHERE r."workflowId" = $1 AND s."nodeId" = 'synthesize' AND s."runId" <> $2 AND s.output IS JSON
           AND NOT COALESCE(r."triggerData"->'dryRun' = 'true'::jsonb OR r."triggerData"->'dryRun' = '"true"'::jsonb, false)) t),
     handled AS MATERIALIZED (
       SELECT j.value->>'item' ref FROM syn
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(syn.o->'rejected') = 'array' THEN syn.o->'rejected' ELSE '[]'::jsonb END) j
       WHERE jsonb_typeof(j.value) = 'object' AND j.value->>'from' = 'swarm.memory.corrections'
         AND NOT starts_with(COALESCE(j.value->>'reason', ''), 'cap')
       UNION
       SELECT e.value #>> '{}' FROM syn
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(syn.o->'actions') = 'array' THEN syn.o->'actions' ELSE '[]'::jsonb END) x
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.value->'evidence') = 'array' THEN x.value->'evidence' ELSE '[]'::jsonb END) e
       WHERE jsonb_typeof(x.value) = 'object' AND x.value->>'tier' = 'propose' AND jsonb_typeof(e.value) = 'string'
         AND starts_with(e.value #>> '{}', 'rating:')),
     rated AS MATERIALIZED (
       SELECT r.id "ratingId", r."memoryId" "ratedId", r."taskId", r.signal, r.reasoning, r."createdAt" "ratedAt",
         CASE WHEN COALESCE(c."chunkIndex", 0) = 0 THEN c.id ELSE (
           SELECT h.id FROM agent_memory h WHERE h.name = c.name AND h."agentId" IS NOT DISTINCT FROM c."agentId" AND h.source = 'manual'
             AND COALESCE(h."chunkIndex", 0) = 0 AND COALESCE(h."totalChunks", 1) = COALESCE(c."totalChunks", 1)
             AND date_trunc('minute', h."createdAt" AT TIME ZONE 'UTC') = date_trunc('minute', c."createdAt" AT TIME ZONE 'UTC')
           ORDER BY h."createdAt", h.id LIMIT 1) END "docId"
       FROM memory_rating r JOIN agent_memory c ON c.id = r."memoryId"
       WHERE r.source = 'explicit-self' AND r.signal < 0 AND length(trim(COALESCE(r.reasoning, ''))) > 0
         AND c.source = 'manual' AND ${NOT_EXT("c.")}),
     q AS MATERIALIZED (
       SELECT r."ratingId", r."docId" "memoryId", r."ratedId", r."taskId", r.signal, r.reasoning, r."ratedAt",
         m.name, m."agentId", m.scope, m.version, m.alpha, m.beta, m."createdAt" "memCreatedAt", m.content, length(m.content) "rawLen",
         COALESCE(m."totalChunks", 1) "totalChunks",
         (COALESCE(m."totalChunks", 1) = 1 AND length(m.content) > $3) big,
         ROW_NUMBER() OVER (PARTITION BY r."docId" ORDER BY r."ratedAt" DESC, r."ratingId") rn,
         MIN(r."ratedAt") OVER (PARTITION BY r."docId") "firstAt"
       FROM rated r JOIN agent_memory m ON m.id = r."docId"
       WHERE ${NOT_EXT("m.")} AND r."ratedAt" > COALESCE(
           (SELECT MAX(v."createdAt") FROM agent_memory_version v WHERE v.memory_id = m.id), m."createdAt")
         AND ('rating:' || r."ratingId") NOT IN (SELECT ref FROM handled WHERE ref IS NOT NULL))
     -- The counts row survives an empty pick (memoryId NULL), so oversize-only backlogs still report.
     SELECT f.*, s.backlog, s.oversize
     FROM (SELECT COUNT(DISTINCT "memoryId") backlog, COUNT(DISTINCT CASE WHEN big THEN "memoryId" END) oversize FROM q) s
     LEFT JOIN (SELECT * FROM q WHERE rn <= 3 AND "memoryId" IN (
       SELECT "memoryId" FROM q WHERE rn = 1 AND NOT big
         AND "memoryId" NOT IN (SELECT jsonb_array_elements_text(CAST(CAST($4 AS text) AS jsonb))) ORDER BY "firstAt" ASC, "memoryId" LIMIT $5)) f ON true
     ORDER BY f."firstAt" ASC, f."memoryId", f.rn`,
    },
    [String(corrWf?.[0]?.wf ?? ""), a.runId ?? "", CORR_SINGLE_MAX, JSON.stringify(seen), CAPS.memoryCorrections * 2],
  );
  // Each page adds only unseen memories, so the loop ends when the queue is exhausted. The page guard is a
  // runaway stop: 50 pages x 20 memories is ten times the backlog seen in prod.
  const CORR_MAX_PAGES = 50;
  // ok false = a page query failed, so the items read so far are not the whole queue.
  let corrOk = !!corrWf;
  let corrCounts: any = null;
  const corrSeen: string[] = [];
  // Multi-chunk bodies may be cut for the prompt: apply refuses edits to them, so they only become proposals.
  const CORR_BODY_MAX = 3000;
  const corrItems: any[] = [];
  const corrHeld = new Set<string>();
  const corrScrubbed = new Set<string>();
  for (let page = 0; corrOk && page < CORR_MAX_PAGES && corrItems.length < CAPS.memoryCorrections; page++) {
    const rows = await corrPage(corrSeen);
    if (rows === null) {
      corrOk = false;
      break;
    }
    corrCounts ??= rows[0] ?? null;
    const fresh = [...new Set(rows.map((r: any) => r.memoryId).filter((id: unknown) => id != null))] as string[];
    if (!fresh.length) break;
    corrSeen.push(...fresh);
    for (const r of rows) {
      if (r.memoryId == null || corrHeld.has(r.memoryId) || corrScrubbed.has(r.memoryId)) continue;
      let item = corrItems.find((x) => x.memoryId === r.memoryId);
      if (!item) {
        if (corrItems.length >= CAPS.memoryCorrections) continue;
        let body = String(r.content ?? "");
        const totalChunks = Number(r.totalChunks);
        // SQLite length() counts code points and JS counts UTF-16 units: re-check, never send a cut single-chunk body.
        if (totalChunks <= 1 && body.length > CORR_SINGLE_MAX) {
          corrHeld.add(r.memoryId);
          continue;
        }
        let joined = totalChunks <= 1;
        if (totalChunks > 1) {
          // Same document match as dreaming-apply (name, agent, chunk count), pinned to chunk 0's write minute.
          const parts = await q(
            "memCorrectionChunks",
            // Same write minute: a text prefix on SQLite, a truncated timestamptz on Postgres.
            {
              sqlite: `SELECT content, length(content) "rawLen" FROM agent_memory WHERE name = $1 AND "agentId" IS $2 AND source = 'manual'
               AND COALESCE("totalChunks", 1) = $3 AND substr("createdAt", 1, 16) = substr($4, 1, 16) ORDER BY "chunkIndex" ASC`,
              postgres: `SELECT content, length(content) "rawLen" FROM agent_memory WHERE name = $1 AND "agentId" IS NOT DISTINCT FROM $2
               AND source = 'manual' AND COALESCE("totalChunks", 1) = $3
               AND date_trunc('minute', "createdAt" AT TIME ZONE 'UTC') = date_trunc('minute', CAST($4 AS timestamptz) AT TIME ZONE 'UTC')
               ORDER BY "chunkIndex" ASC NULLS FIRST`,
            },
            [r.name, r.agentId ?? null, totalChunks, r.memCreatedAt],
          );
          if (parts?.length) body = joinChunks(parts.map((x: any) => String(x.content ?? "")));
          joined = parts?.length === totalChunks;
          if (parts?.some((x: any) => scrubbedRead(String(x.content ?? ""), x.rawLen))) {
            corrScrubbed.add(r.memoryId);
            continue;
          }
        }
        if (scrubbedRead(String(r.content ?? ""), r.rawLen)) {
          corrScrubbed.add(r.memoryId);
          continue;
        }
        const cut = totalChunks > 1 && body.length > CORR_BODY_MAX;
        item = {
          memoryId: r.memoryId,
          name: r.name,
          agentId: r.agentId ?? null,
          scope: r.scope,
          version: Number(r.version ?? 1),
          alpha: Number(r.alpha),
          beta: Number(r.beta),
          totalChunks,
          multiChunk: totalChunks > 1,
          content: cut ? body.slice(0, CORR_BODY_MAX) : body,
          // true = the body shown is not the whole memory (cut for the prompt, or a chunk read came back short).
          contentTruncated: cut || !joined,
          notes: [],
        };
        corrItems.push(item);
      }
      item.notes.push({
        ratingId: r.ratingId,
        // The chunk row the agent rated; differs from memoryId when the rating was on a later chunk.
        ratedMemoryId: r.ratedId,
        taskId: r.taskId ?? null,
        signal: Number(r.signal),
        ratedAt: r.ratedAt,
        note: String(r.reasoning ?? "").slice(0, 1000),
      });
    }
  }
  const created = await q(
    "memCreatedInWindow",
    `SELECT source, COUNT(*) n FROM agent_memory WHERE "createdAt" > $1 AND ${NOT_EXT()} GROUP BY source`,
    [windowStart],
  );
  const cnt = (s: string) => Number((created ?? []).find((x: any) => x.source === s)?.n ?? 0);
  const memory = {
    exactDuplicates: (dups ?? []).map((x: any) => ({
      contentHash: x.contentHash,
      ids: String(x.ids ?? "").split("|"),
      names: String(x.names ?? "").split("|"),
    })),
    unhelpful: unhelpful ?? [],
    badKeys: badKeys ?? [],
    // ok false = a queue page failed, so the list may be short or empty; it is not "nothing to correct".
    corrections: {
      ok: corrOk,
      cap: CAPS.memoryCorrections,
      backlog: Number(corrCounts?.backlog ?? 0),
      // Single-chunk memories over CORR_SINGLE_MAX chars: held out, never sent cut (synthesis could replace them).
      oversize: Number(corrCounts?.oversize ?? 0) + corrHeld.size,
      // Memories whose body came back scrubbed: held out, never sent (a replace would persist the marker).
      scrubbed: corrScrubbed.size,
      items: corrItems,
    },
    createdInWindow: {
      manual: cnt("manual"),
      taskCompletion: cnt("task_completion"),
      sessionSummary: cnt("session_summary"),
      fileIndex: cnt("file_index"),
    },
  };

  // v3 (plan-v3 §6-7): the previous run's full cost (publish + scriptify included) and the learning feedback.
  const budget: any = { cap: BUDGET_USD, softCap: 22, prevRunId: night.previousRunId ?? null, prevRunUsd: null, overBudget: false };
  if (night.previousRunId) {
    const c = await q(
      "prevRunCost",
      `SELECT ROUND(CAST(SUM(c."totalCostUsd") AS numeric), 2) usd, COUNT(DISTINCT t.id) tasks FROM session_costs c JOIN agent_tasks t ON t.id = c."taskId" WHERE t."workflowRunId" = $1`,
      [night.previousRunId],
    );
    budget.prevRunUsd = c?.[0]?.usd === null || c?.[0]?.usd === undefined ? null : Number(c[0].usd);
    budget.prevRunTasks = Number(c?.[0]?.tasks ?? 0);
    budget.overBudget = budget.prevRunUsd !== null && budget.prevRunUsd > budget.softCap;
  }
  const learning: any = { recent: [], candidates: [], pins: [] };
  try {
    const list = async (prefix: string, limit: number) => {
      const r: any = await ctx.swarm.kv_list({ namespace: "dreaming-v2", prefix, limit });
      return (r?.data?.entries ?? r?.entries ?? []).map((e: any) => {
        let v = e.value;
        if (typeof v === "string") try { v = JSON.parse(v); } catch {}
        return { key: e.key, value: v };
      });
    };
    const rowsL = (await list("learn:", 60)).filter((e: any) => e.key !== "learn:latest" && e.value?.at).sort((x: any, y: any) => String(y.value.at).localeCompare(String(x.value.at)));
    learning.recent = rowsL.slice(0, 7).map((e: any) => ({ runId: e.value.runId, at: e.value.at, learning: e.value.metrics?.learning ?? null, trend: e.value.trend ?? null }));
    learning.candidates = (rowsL[0]?.value?.candidates ?? []).slice(0, 10);
    learning.pins = (await list("pin:", 200)).map((e: any) => ({ key: e.key, probe: e.value?.probe ?? null, lane: String(e.key).split(":")[1] ?? null })).slice(0, 100);
  } catch (e: any) {
    errors.push(`learning: ${String(e?.message ?? e).slice(0, 200)}`);
  }
  const v3Writes = !dryRun && (a.v3Writes === "on" || a.v3Writes === true);
  const pickId = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  let leadAgentId = pickId(a.leadAgentId);
  if (!leadAgentId) {
    const lead = await q("lead", `SELECT id FROM agents WHERE "isLead" = true ORDER BY "createdAt" ASC, id LIMIT 1`);
    leadAgentId = String(lead?.[0]?.id ?? "");
  }
  // No lead = nobody may run the Lead-authority steps, so the run goes quiet instead of pooling them.
  if (!leadAgentId) errors.push("lead: no leadAgentId input and no agent with isLead = 1");

  return {
    ok: roster.length > 0 && leadAgentId !== "",
    dryRun,
    v3Writes,
    budget,
    learning,
    runId: a.runId ?? null,
    leadAgentId,
    coderAgentId: pickId(a.coderAgentId),
    writerAgentId: pickId(a.writerAgentId),
    windowStart,
    generatedAt,
    errors,
    caps: CAPS,
    agents,
    skippedAgents,
    budgetUsd: BUDGET_USD,
    night,
    workflowChanges,
    workflowSnapshot,
    swarm: { blockerDigest, audits, skills, memory },
  };
}

