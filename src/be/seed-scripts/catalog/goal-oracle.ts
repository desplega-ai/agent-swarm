import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";

// Oracle for a goal: a fixed, external acceptance list, pinned by sha256 on the goal row
// (oracleRef) and judged item by item. "met" holds only when every in-scope item passes on
// evidence from this check run and the oracle bytes match the pin. The check script is not
// pinned (v4): goal-tick records its version instead.
//
// Oracle file (agent-fs JSON):
//   { version, title, kind: "parity"|"metric"|"subgoals", spec?, items: [
//     { id, requirement, source, verifier: { kind: "harness"|"script"|"judge"|"metric"|"subgoal"|"manual", ref? },
//       scope: "in" | "deferred:<goalId|new|parent>" } ] }
// An inline oracle (path "inline") keeps its items on oracleRef.items; the pin is the
// sha256 of JSON.stringify(items).
// shortcut: pins are detected on read, not prevented on write; upgrade to a core column ACL if a pin is ever forged.
export const argsSchema = z.object({
  action: z.enum(["validate", "pin", "evaluate", "verifySignature"]),
  path: z.string().optional(),
  oracle: z.any().optional(),
  scriptName: z.string().optional(),
  scope: z.enum(["agent", "global"]).optional(),
  scopeId: z.string().optional(),
  goal: z.any().optional(),
  check: z.any().optional(),
  requestId: z.string().optional(),
  sha256: z.string().optional(),
  requesterUserId: z.string().optional(),
  // Install settings from the goal-driver workflow inputs: appId is the Goals app; the agent-fs
  // fields locate file oracles (empty: inline oracles only).
  lane: z.object({
    appId: z.string(),
    agentFsLiveUrl: z.string().optional(),
    agentFsOrgId: z.string().optional(),
    agentFsDriveId: z.string().optional(),
  }).passthrough().optional(),
});

// Set from args.lane at the start of each run (every run evaluates the module afresh).
let APP = "";
let AFS = "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERIFIERS = ["harness", "script", "judge", "metric", "subgoal", "manual"];

// pg-port 2026-11: db_query dialect, read once per run. "sqlite" sends the original SQL unchanged.
// Keyed on ctx.swarm (the query helper only sees sw).
const dialectBySw = new WeakMap<object, Promise<"sqlite" | "postgres">>();
function dbDialectSw(sw: any): Promise<"sqlite" | "postgres"> {
  let p = dialectBySw.get(sw);
  if (!p) {
    p = (async () => {
      // A failed probe (429 concurrency cap, timeout) is retried; an answered probe with another dialect throws.
      for (let attempt = 0; ; attempt++) {
        let r: any, failure = "";
        try { r = await sw.db_query({ sql: "SELECT 1 AS one" } as any); } catch (e: any) { failure = String(e?.message ?? e); }
        const data = r?.data ?? r;
        const d = data?.dialect;
        if (d === "sqlite" || d === "postgres") return d;
        if (!failure && r?.success !== false && Array.isArray(data?.rows)) throw new Error(`db_query dialect unknown: ${String(d)}`);
        if (attempt >= 3) throw new Error(`db_query dialect probe failed: ${(failure || String(data?.message ?? data?.error ?? r?.message ?? d)).slice(0, 200)}`);
        await new Promise((ok) => setTimeout(ok, 500 * (attempt + 1)));
      }
    })();
    p.catch(() => dialectBySw.delete(sw));
    dialectBySw.set(sw, p);
  }
  return p;
}

function un(r: any): any {
  let p = r;
  for (let i = 0; i < 3 && p && typeof p === "object" && "data" in p && p.data !== undefined && !Array.isArray(p) && !("rows" in p) && !("row" in p); i++) p = p.data;
  return p;
}
// app_row_get: the row, or null only when the tool confirms the row is gone; any other failure throws.
function rowOrNull(r: any, what: string): any {
  const p = un(r);
  if (p?.row) return p.row;
  const msg = String(r?.message ?? p?.message ?? "");
  if (r?.success === false && (r?.status ?? 200) === 200 && /^Row not found\.?$/.test(msg)) return null;
  throw new Error(`${what} read failed: ${JSON.stringify(r).slice(0, 300)}`);
}
function rowsOrThrow(r: any, what: string): any[] {
  const p = un(r);
  if (Array.isArray(p?.rows)) return p.rows;
  throw new Error(`${what} list failed: ${JSON.stringify(r).slice(0, 300)}`);
}
function js(v: any): any {
  if (typeof v === "string") { try { return JSON.parse(v); } catch { return v; } }
  return v;
}
async function sha256(text: string): Promise<string> {
  const b = new TextEncoder().encode(text);
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b))).map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function validateOracle(o: any): string[] {
  const errs: string[] = [];
  if (!o || typeof o !== "object") return ["oracle is not a JSON object"];
  if (!Array.isArray(o.items) || o.items.length === 0) return ["items must be a non-empty array"];
  const ids = new Set<string>();
  let inScope = 0;
  for (const [i, it] of o.items.entries()) {
    const at = `items[${i}]${it?.id ? ` (${it.id})` : ""}`;
    if (!it?.id || typeof it.id !== "string") { errs.push(`${at}: id missing`); continue; }
    if (ids.has(it.id)) errs.push(`${at}: duplicate id`);
    ids.add(it.id);
    if (!it.requirement) errs.push(`${at}: requirement missing`);
    const sc = String(it.scope ?? "");
    if (sc === "in") {
      inScope++;
      if (!it.verifier || typeof it.verifier !== "object" || !VERIFIERS.includes(it.verifier.kind)) errs.push(`${at}: in-scope item needs a verifier of kind ${VERIFIERS.join("|")}`);
      else if (it.verifier.kind === "subgoal" && !UUID.test(String(it.verifier.ref ?? ""))) errs.push(`${at}: subgoal verifier needs ref = child goal id`);
    } else if (sc.startsWith("deferred:")) {
      const t = sc.slice(9);
      if (!(t === "new" || t === "parent" || UUID.test(t))) errs.push(`${at}: deferred target must be a goal id, new or parent`);
    } else errs.push(`${at}: scope must be in or deferred:<goal>`);
  }
  if (inScope === 0) errs.push("at least 1 item must be scope in");
  return errs;
}

export default async function (args: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  const a: any = args ?? {};
  if (!a.lane?.appId) return { ok: false, error: "lane.appId missing: pass the Goals app id (the goal-driver workflow's appId input)" };
  APP = a.lane.appId;
  const lane = a.lane;
  AFS = lane.agentFsLiveUrl && lane.agentFsOrgId && lane.agentFsDriveId
    ? `${String(lane.agentFsLiveUrl).replace(/\/+$/, "")}/orgs/${lane.agentFsOrgId}/drives/${lane.agentFsDriveId}/files/`
    : "";
  const sw: any = ctx.swarm;

  async function q(sql: string, params: any[] = []): Promise<any[]> {
    const p = un(await sw.db_query({ sql, params }));
    if (!p || !Array.isArray(p.columns)) throw new Error("db_query failed: " + JSON.stringify(p).slice(0, 200));
    return p.rows.map((row: any[]) => Object.fromEntries(p.columns.map((c: string, i: number) => [c, row[i]])));
  }
  async function readFile(path: string): Promise<{ text: string; sha256: string; json: any }> {
    if (!AFS) throw new Error(`ORACLE_UNREADABLE: agent-fs not configured (lane.agentFs*), cannot read ${path}`);
    const segs = path.split("/").filter(Boolean);
    // oracleRef.path is app-writable: keep it inside the lane drive (same rule as normalizeStoredKey in src/fs/provider.ts).
    const bad = (s: string) => { let d = s; try { d = decodeURIComponent(s); } catch { /* literal */ } return d === "." || d === ".." || d.includes("/") || d.includes("\\") || d.includes("\0"); };
    if (!segs.length || segs.some(bad)) throw new Error(`ORACLE_UNREADABLE: oracle path must be a file path inside the lane drive, got ${JSON.stringify(path).slice(0, 120)}`);
    const p = segs.map(encodeURIComponent).join("/");
    const r = await ctx.stdlib.fetch(AFS + p + "/raw", { headers: { Authorization: "Bearer [REDACTED:AGENT_FS_API_KEY]", Accept: "application/octet-stream" } });
    if (!r.ok) throw new Error(`ORACLE_UNREADABLE: agent-fs ${r.status} on ${path}`);
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* reported by validate */ }
    return { text, sha256: await sha256(text), json };
  }
  async function readOracle(ref: any): Promise<{ sha256: string; oracle: any }> {
    if (ref?.path === "inline") return { sha256: await sha256(JSON.stringify(ref.items ?? [])), oracle: { kind: ref.kind, items: ref.items ?? [] } };
    const f = await readFile(String(ref?.path ?? ""));
    return { sha256: f.sha256, oracle: f.json };
  }
  // The agent this run acts as: an agent-scope check without an explicit scopeId resolves in
  // its scope, the same scope a nested script_run from goal-tick resolves in.
  async function homeScope(): Promise<string | null> {
    const c: any = (ctx as any).caller;
    if (c?.agentId) return String(c.agentId);
    try { return un(await sw.agent_info({}))?.id ?? null; } catch { return null; }
  }
  async function scriptHash(name: string, scope: string, scopeId?: string | null): Promise<{ contentHash: string; scopeId: string | null } | null> {
    const sid = scope === "agent" ? (scopeId ?? (await homeScope())) : null;
    if (scope === "agent" && !sid) return null;
    const dialect = await dbDialectSw(sw);
    const r = scope === "global"
      ? (await q(dialect === "sqlite" ? "SELECT contentHash, scopeId FROM scripts WHERE name = ? AND scope = 'global' LIMIT 1" : `SELECT "contentHash", "scopeId" FROM scripts WHERE name = $1 AND scope = 'global' LIMIT 1`, [name]))[0]
      : (await q(dialect === "sqlite" ? "SELECT contentHash, scopeId FROM scripts WHERE name = ? AND scope = 'agent' AND scopeId = ? LIMIT 1" : `SELECT "contentHash", "scopeId" FROM scripts WHERE name = $1 AND scope = 'agent' AND "scopeId" = $2 LIMIT 1`, [name, sid]))[0];
    return r?.contentHash ? { contentHash: String(r.contentHash), scopeId: r.scopeId ?? null } : null;
  }
  // A failed read throws (the check reports an error); only a confirmed missing row is null.
  async function rows(model: string, equals: any): Promise<any[]> {
    return rowsOrThrow(await sw.app_rows_list({ appId: APP, model, equals, limit: 1000 }), model);
  }
  async function getGoal(id: string): Promise<any> {
    return rowOrNull(await sw.app_row_get({ appId: APP, model: "goal", rowId: id }), `goal ${id}`);
  }
  function openGaps(g: any): any[] {
    const gs = js(g?.gaps);
    return Array.isArray(gs) ? gs.filter((x: any) => x && x.state !== "deferred") : [];
  }

  if (a.action === "validate") {
    let o = a.oracle;
    let sha: string | null = null;
    if (!o && a.path) { const f = await readFile(a.path); o = f.json; sha = f.sha256; if (!o) return { ok: false, errors: ["file is not JSON"], sha256: sha }; }
    const errors = validateOracle(o);
    const items: any[] = Array.isArray(o?.items) ? o.items : [];
    return { ok: errors.length === 0, errors, sha256: sha, kind: o?.kind ?? null, inCount: items.filter((i) => i?.scope === "in").length, deferredCount: items.filter((i) => String(i?.scope ?? "").startsWith("deferred:")).length };
  }

  if (a.action === "pin") {
    const out: any = { ok: true };
    if (a.path) {
      const f = await readFile(a.path);
      const errors = validateOracle(f.json);
      if (errors.length) return { ok: false, errors };
      out.oracle = { path: a.path, sha256: f.sha256, kind: f.json.kind ?? "parity" };
    }
    if (a.scriptName) {
      const h = await scriptHash(a.scriptName, a.scope ?? "global", a.scopeId);
      if (!h) return { ok: false, errors: [`check script ${a.scriptName} (${a.scope ?? "global"}) not found`] };
      out.checkPin = { scriptName: a.scriptName, scope: a.scope ?? "global", scopeId: h.scopeId, contentHash: h.contentHash };
    }
    return out;
  }

  if (a.action === "verifySignature") {
    const dialect = await dbDialectSw(sw);
    const r = (await q(dialect === "sqlite" ? "SELECT id, status, questions, approvals FROM approval_requests WHERE id = ?" : `SELECT id, status, questions::text AS questions, approvals FROM approval_requests WHERE id = $1`, [a.requestId ?? ""]))[0];
    if (!r) return { ok: false, reason: "request not found" };
    if (r.status !== "approved") return { ok: false, reason: `request ${r.status}, not approved` };
    const votes: any[] = (js(r.approvals) ?? []).filter((v: any) => v?.approved === true);
    if (votes.length === 0) return { ok: false, reason: "no approving vote" };
    const human = votes.filter((v) => v.responder && v.responder !== "operator");
    if (human.length === 0) return { ok: false, reason: "operator vote", detail: "every approving vote came from the shared key (responder operator); claimedRespondedBy is unverified" };
    // Chat-button votes already carry the mapped user id as responder (via.platformUserId is
    // the Slack user), so a responder match covers both the dashboard and chat paths.
    const mine = human.filter((v) => a.requesterUserId && v.responder === a.requesterUserId);
    if (mine.length === 0) return { ok: false, reason: "responder is not the requester", responders: human.map((v) => v.responder) };
    if (!a.sha256 || !String(r.questions ?? "").includes(a.sha256)) return { ok: false, reason: "oracle sha256 not in the signed question" };
    return { ok: true, requestId: r.id, responder: mine[0].responder, via: mine[0].via ?? null, respondedAt: mine[0].respondedAt ?? null };
  }

  // ---------------- evaluate ----------------
  const g = a.goal ?? {};
  const c = a.check ?? {};
  const ref = js(g.oracleRef);
  if (!ref || typeof ref !== "object" || !ref.path) return { verdict: c.verdict, reason: c.reason, legacy: true };
  const err = (reason: string, hitlKind: string | null) => ({ verdict: "error", reason, hitlKind, coverage: g.coverage ?? null, gaps: null });

  // Pin 1: the oracle bytes match the row pin, and the row pin matches the pin event.
  let cur: { sha256: string; oracle: any };
  try { cur = await readOracle(ref); } catch (e: any) { return err(String(e?.message ?? e).slice(0, 300), null); }
  if (cur.sha256 !== ref.sha256) return err(`oracle hash mismatch: pinned ${String(ref.sha256).slice(0, 12)}, ${ref.path === "inline" ? "inline items" : ref.path} now ${cur.sha256.slice(0, 12)}`, "oracle-change");
  // app_rows_list returns rows in id order, not time order: sort so the last pin is the newest.
  const pins = (await rows("goal_event", { goalId: g.id, kind: "oracle" })).sort((x, y) => String(x.createdAt ?? "").localeCompare(String(y.createdAt ?? ""))).map((e) => String(e.reason ?? "").match(/^\[pin\] sha256=([0-9a-f]{64})/)?.[1]).filter(Boolean);
  if (pins.length && pins[pins.length - 1] !== ref.sha256) return err(`oracle hash mismatch: row pin ${String(ref.sha256).slice(0, 12)} differs from pin event ${String(pins[pins.length - 1]).slice(0, 12)}`, "oracle-change");
  const verrs = validateOracle(cur.oracle);
  if (verrs.length) return err(`oracle invalid: ${verrs.slice(0, 3).join("; ")}`, "oracle-change");

  // v4 (2026-11-29): no judge pin. A check script edit no longer freezes the goal; goal-tick
  // records the check script version on every check event and writes a "check changed" event.
  if (c.verdict === "error") return { verdict: "error", reason: c.reason, hitlKind: null, coverage: g.coverage ?? null, gaps: null };

  // Map result items to oracle items. A legacy check without items is one item, objective.
  const res: any[] = Array.isArray(c.items) ? c.items : [{ id: "objective", pass: c.verdict === "met", detail: c.reason }];
  const byId: Record<string, any> = Object.fromEntries(res.filter((r) => r && r.id).map((r) => [String(r.id), r]));
  const gaps: any[] = [];
  const missing: string[] = [];
  const manual: string[] = [];
  let inN = 0;
  let passN = 0;
  for (const it of cur.oracle.items as any[]) {
    const sc = String(it.scope ?? "");
    if (sc.startsWith("deferred:")) {
      const t = sc.slice(9);
      gaps.push({ id: it.id, state: "deferred", detail: `deferred to ${t === "parent" ? (g.parentGoalId ? `parent ${String(g.parentGoalId).slice(0, 8)}` : "parent") : t}` });
      continue;
    }
    inN++;
    const v = it.verifier ?? {};
    if (v.kind === "metric") {
      if (c.verdict === "met") passN++;
      else gaps.push({ id: it.id, state: c.verdict === "pending" ? "unverified" : "unmet", detail: String(c.reason ?? "").slice(0, 200) });
      continue;
    }
    if (v.kind === "subgoal") {
      const kid = UUID.test(String(v.ref ?? "")) ? await getGoal(String(v.ref)) : null;
      const ok = !!kid && (kid.status === "met" || kid.status === "holding") && openGaps(kid).length === 0;
      if (ok) passN++;
      else gaps.push({ id: it.id, state: kid && (kid.status === "met" || kid.status === "holding") ? "unmet" : "unmet", detail: kid ? `sub-goal ${String(kid.id).slice(0, 8)} ${kid.status}${openGaps(kid).length ? `, ${openGaps(kid).length} open gaps` : ""}` : `sub-goal ${v.ref} not found` });
      continue;
    }
    if (v.kind === "manual") {
      manual.push(it.id);
      gaps.push({ id: it.id, state: "unverified", detail: "manual item: needs a person to accept" });
      continue;
    }
    const r = byId[String(v.ref ?? it.id)];
    if (!r) { missing.push(it.id); gaps.push({ id: it.id, state: "unverified", detail: `no result for verifier ${v.kind}:${v.ref ?? it.id} in this check run` }); continue; }
    if (r.pass === true) passN++;
    else gaps.push({ id: it.id, state: "unmet", detail: String(r.detail ?? "failed").slice(0, 200) });
  }
  const unmet = gaps.filter((x) => x.state === "unmet").map((x) => x.id);
  const unver = gaps.filter((x) => x.state === "unverified").map((x) => x.id);
  const deferred = gaps.filter((x) => x.state === "deferred").map((x) => x.id);
  const verdict = passN === inN ? "met" : c.verdict === "pending" && unmet.length === 0 ? "pending" : "not_met";
  const parts = [`${passN}/${inN} oracle items pass`];
  if (unmet.length) parts.push(`${unmet.length} unmet: ${unmet.join(", ")}`);
  if (unver.length) parts.push(`${unver.length} unverified: ${unver.join(", ")}`);
  if (deferred.length) parts.push(`${deferred.length} deferred: ${deferred.join(", ")}`);
  const reason = `${parts.join("; ")}. Judge: ${String(c.reason ?? "").slice(0, 200)}`;
  let parent: any = null;
  if (g.parentGoalId && UUID.test(String(g.parentGoalId))) {
    const p = await getGoal(String(g.parentGoalId));
    if (p) parent = { id: p.id, title: p.title, coverage: p.coverage ?? null, open: openGaps(p).map((x: any) => x.id) };
  }
  let coverage = `${passN}/${inN}`;
  if (parent?.coverage) coverage += ` (parent ${parent.coverage})`;
  return { verdict, reason: reason.slice(0, 1000), hitlKind: null, coverage, gaps, inCount: inN, passCount: passN, unmet, unverified: unver, deferred, missing, manual, parent, oracleSha256: cur.sha256 };
}

