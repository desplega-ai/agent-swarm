import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";

export const argsSchema = z.object({
  op: z.enum(["create", "update", "pause", "resume", "cancel", "answer", "sign", "rebase-oracle"]),
  // sign: approval request id whose question carries the oracle sha256.
  requestId: z.string().optional(),
  // rebase-oracle: new oracle path and/or new judge; applies only when a person answers.
  path: z.string().optional(),
  judge: z.object({ scriptName: z.string(), scope: z.enum(["agent", "global"]).optional(), scopeId: z.string().optional() }).optional(),
  // rebase-oracle with judge: the judge's checkSpec (its args); checkKind becomes "script".
  checkSpec: z.any().optional(),
  goalId: z.string().nullable().optional(),
  hitlId: z.string().optional(),
  goal: z.any().optional(),
  values: z.any().optional(),
  decision: z.string().optional(),
  addIterations: z.any().optional(),
  addBudgetUsd: z.any().optional(),
  addDays: z.any().optional(),
  answer: z.string().optional(),
  caller: z.any().optional(),
  // create only: validate and return the row it would write, write nothing.
  dryRun: z.any().optional(),
  // Install settings from the goal-driver workflow inputs (goal-tick passes them on); appId is the Goals app.
  lane: z.object({ appId: z.string() }).passthrough().optional(),
  // Set by the app action runner (never by the caller) when a Goals app button runs this script.
  app: z.object({ id: z.string() }).passthrough().optional(),
});

// Set from args.lane at the start of each run (every run evaluates the module afresh).
let APP = "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// v14: a person acted on the goal, so its "what's needed" line (written by goal-tick v18) is cleared.
// v15: also the one-click request link; goal-tick v19 withdraws the open request on its next tick.
const CLEAR = { needsYou: "", needsKey: "", askLine: "" };

function un(r: any): any {
  let p = r;
  for (let i = 0; i < 3 && p && typeof p === "object" && "data" in p && p.data !== undefined && !("rows" in p) && !("row" in p); i++) p = p.data;
  return p;
}
function num(v: any, d: number): number {
  const n = Number(v);
  return v === null || v === undefined || v === "" || isNaN(n) ? d : n;
}
// Form booleans arrive as true/false, "true"/"false" or the edit form's "on"/"off".
function bool(v: any): boolean | undefined {
  if (v === true || v === "true" || v === "on" || v === 1) return true;
  if (v === false || v === "false" || v === "off" || v === 0) return false;
  return undefined;
}
// Display cap for the app's Iter column: N/5, or N/∞ for a forever goal.
function capLabel(forever: boolean, maxIterations: number): string {
  return forever ? "∞" : String(maxIterations);
}

export default async function (args: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  const a: any = args ?? {};
  // As an app action the caller's input may carry a lane of its own: only the runner-set app.id counts.
  if (a.app?.id) a.lane = { appId: String(a.app.id) };
  if (!a.lane?.appId) return { ok: false, error: "lane.appId missing: pass the Goals app id (the goal-driver workflow's appId input)" };
  APP = a.lane.appId;
  const sw: any = ctx.swarm;
  const who = a.caller?.name ?? (a.caller?.id ? `${a.caller.kind}:${a.caller.id}` : a.caller?.kind ?? "unknown");
  const now = new Date();

  async function getRow(model: string, id: string): Promise<any> {
    if (!id || !UUID.test(id)) throw new Error(`${model} id missing or invalid`);
    const r = un(await sw.app_row_get({ appId: APP, model, rowId: id }));
    if (!r?.row) throw new Error(`${model} ${id} not found`);
    return r.row;
  }
  async function patch(model: string, id: string, values: any): Promise<any> {
    const r = un(await sw.app_row_patch({ appId: APP, model, rowId: id, values }));
    if (!r?.row) throw new Error(`${model} patch failed: ${JSON.stringify(r).slice(0, 300)}`);
    return r.row;
  }
  // A refused list throws: it is never "no rows" (a pause would skip the sub-goals).
  async function list(model: string, equals: any, limit: number): Promise<any[]> {
    const r = un(await sw.app_rows_list({ appId: APP, model, equals, limit }));
    if (!Array.isArray(r?.rows)) throw new Error(`${model} list failed: ${JSON.stringify(r).slice(0, 300)}`);
    return r.rows;
  }
  // Any app user can write the goal row and this script cancels as its agent, so an id on the row counts
  // only when the task, or a superseded task it resumes, carries the goal's tag (goal-tick sets it).
  async function startedBy(g: any, taskId: string): Promise<boolean> {
    const r = un(await sw.db_query({
      sql: `WITH RECURSIVE chain(tags, "parentTaskId", n) AS (
        SELECT tags, "parentTaskId", 0 FROM agent_tasks WHERE id = $1
        UNION ALL SELECT p.tags, p."parentTaskId", c.n + 1 FROM chain c JOIN agent_tasks p ON p.id = c."parentTaskId" WHERE p.status = 'superseded' AND c.n < 10
      ) SELECT tags FROM chain`,
      params: [taskId],
    }));
    return (r?.rows ?? []).some((row: any[]) => (js(row[0]) ?? []).includes(`goal:${g.id}`));
  }
  async function kids(id: string): Promise<any[]> {
    return list("goal", { parentGoalId: id }, 200);
  }
  // max caps display text; a proposal event passes Infinity because op answer parses it back.
  async function event(g: any, kind: string, reason: string, max = 500) {
    await sw.app_row_create({ appId: APP, model: "goal_event", values: { goalId: g.id, goalTitle: g.title, kind, reason: reason.length > max ? reason.slice(0, max) : reason, actor: who } });
  }
  async function oracle(x: any): Promise<any> {
    const r = un(await sw.script_run({ name: "goal-oracle", scope: "global", args: { lane: a.lane, ...x } }));
    if (!r || typeof r !== "object" || !("result" in r)) throw new Error(`goal-oracle ${x.action} failed: ${JSON.stringify(r).slice(0, 300)}`);
    return r.result;
  }
  function js(v: any): any {
    if (typeof v === "string") { try { return JSON.parse(v); } catch { return v; } }
    return v;
  }
  // The pin event is the second copy of the oracle pin; goal-oracle evaluate compares the row
  // pin against the latest one, so a row patch of both path and sha256 is still caught.
  function pinReason(ref: any): string {
    return `[pin] sha256=${ref.sha256} path=${ref.path} kind=${ref.kind}`;
  }
  async function signature(ref: any): Promise<any> {
    if (!ref?.signatureRequestId) return { ok: false, reason: "no signature request" };
    return oracle({ action: "verifySignature", requestId: ref.signatureRequestId, sha256: ref.sha256, requesterUserId: ref.requesterUserId });
  }
  function isUser(): boolean {
    return a.caller?.kind === "user";
  }
  // Goal summary for terminal messages: what is left, never a bare "stopped".
  function leftText(g: any): string {
    const gaps = (js(g.gaps) ?? []) as any[];
    const open = Array.isArray(gaps) ? gaps.filter((x) => x?.state !== "deferred").map((x) => x.id) : [];
    return `${g.coverage ? `${g.coverage}. ` : ""}${open.length ? `Unmet: ${open.join(", ")}` : g.lastReason ? `Last check: ${String(g.lastReason).slice(0, 300)}` : "Not checked yet"}`;
  }
  async function stopNotice(g: any) {
    if (!g.slackTaskId || !UUID.test(String(g.slackTaskId))) return;
    try { await sw.slack_reply({ taskId: g.slackTaskId, message: `Goal stopped, not met: ${String(g.title ?? g.id).replace(/[.\s]+$/, "")}. ${leftText(g)}` }); } catch { /* best effort */ }
  }

  if (a.op === "create") {
    const v: any = { ...(a.values ?? a.goal ?? {}) };
    if (!v.title) throw new Error("title is required");
    let cs = v.checkSpec;
    if (typeof cs === "string") {
      const t = cs.trim();
      cs = t ? JSON.parse(t) : {};
    }
    const start = v.start === true || v.start === "true";
    const forever = bool(v.forever) ?? false;
    const workMode = v.workMode ?? "task";
    const checkKind = v.checkKind ?? "manual";
    const objective = String(v.objective ?? "");
    // I3: the requester's objective is never replaced by the check contract.
    if (v.acceptance && String(v.acceptance).trim() === objective.trim()) throw new Error("objective equals acceptance: keep the requester's objective in objective and the check contract in acceptance (I3)");
    // I1: a product or mission goal needs a pinned external oracle before iteration 1.
    const inRef = js(v.oracleRef);
    const hasFile = !!(inRef && typeof inRef === "object" && inRef.path && inRef.path !== "inline");
    if ((workMode === "workflow" || workMode === "rpi" || v.oracle !== undefined) && !hasFile) {
      throw new Error(`oracleRef required: a ${workMode === "workflow" || workMode === "rpi" ? `workMode ${workMode}` : "product"} goal needs oracleRef {path, kind} naming an oracle.json in agent-fs (I1)`);
    }
    let oracleRef: any;
    if (hasFile) {
      const p = await oracle({ action: "pin", path: inRef.path });
      if (!p.ok) throw new Error(`oracleRef invalid: ${(p.errors ?? []).join("; ")}`);
      if (inRef.sha256 && inRef.sha256 !== p.oracle.sha256) throw new Error(`oracleRef.sha256 ${String(inRef.sha256).slice(0, 12)} does not match ${inRef.path} (${p.oracle.sha256.slice(0, 12)})`);
      oracleRef = { path: inRef.path, sha256: p.oracle.sha256, kind: inRef.kind ?? p.oracle.kind ?? "parity" };
      const uid = inRef.requesterUserId ?? v.requesterUserId ?? (a.caller?.kind === "user" ? a.caller.id : undefined);
      if (uid) oracleRef.requesterUserId = uid;
      if (inRef.signatureRequestId) oracleRef.signatureRequestId = inRef.signatureRequestId;
    } else {
      // Any other goal: an auto metric oracle with one item, the check itself.
      const items = [{ id: "objective", requirement: objective || String(v.title), source: "goal row (auto metric oracle)", verifier: { kind: "metric" }, scope: "in" }];
      const b = new TextEncoder().encode(JSON.stringify(items));
      const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b))).map((x) => x.toString(16).padStart(2, "0")).join("");
      oracleRef = { path: "inline", kind: "metric", items, sha256: sha };
    }
    let csObj = cs;
    let checkPin: any = null;
    if (checkKind === "script") {
      if (!csObj?.scriptName) throw new Error("checkSpec.scriptName is required for checkKind script");
      // An agent check keeps its explicit owner (scopeId); without one, goal-oracle pins it in
      // the scope of the agent running this, the scope goal-tick's nested script_run uses.
      const p = await oracle({ action: "pin", scriptName: csObj.scriptName, scope: csObj.scope ?? "global", ...(csObj.scope === "agent" && csObj.scopeId ? { scopeId: String(csObj.scopeId) } : {}) });
      if (!p.ok) throw new Error(`checkPin failed: ${(p.errors ?? []).join("; ")}`);
      checkPin = p.checkPin;
      if (checkPin.scope === "agent" && checkPin.scopeId) cs = { ...csObj, scopeId: checkPin.scopeId };
    }
    // I8: a parity oracle stays paused until a person signs its sha256.
    let awaitingSignature = false;
    if (oracleRef.kind === "parity") {
      const sg = await signature(oracleRef);
      oracleRef.signature = sg.ok ? { ok: true, requestId: sg.requestId, responder: sg.responder } : { ok: false, reason: sg.reason };
      awaitingSignature = !sg.ok;
    }
    const values: any = {
      title: String(v.title),
      objective,
      checkKind: v.checkKind ?? "manual",
      checkSpec: cs ?? {},
      workMode: v.workMode ?? "task",
      modelTier: v.modelTier ?? "regular",
      cooldownMinutes: num(v.cooldownMinutes, 0),
      maxIterations: num(v.maxIterations, 3),
      budgetUsd: num(v.budgetUsd, 5),
      forever,
      iterCap: capLabel(forever, num(v.maxIterations, 3)),
      holdMinutes: num(v.holdMinutes, 0),
      episode: 1,
      totalSpentUsd: 0,
      iterations: 0,
      spentUsd: 0,
      sameReasonStreak: 0,
      inflightTaskIds: [],
      status: start && !awaitingSignature ? "active" : "paused",
      requester: v.requester ?? who,
      oracleRef,
      refunds: 0,
    };
    if (checkPin) values.checkPin = checkPin;
    if (v.acceptance) values.acceptance = String(v.acceptance);
    if (v.routing && typeof js(v.routing) === "object") values.routing = js(v.routing);
    for (const k of ["ownerAgentId", "briefTemplate", "workflowId", "parentGoalId", "deadline", "slackChannelId", "slackThreadTs", "slackTaskId", "approvedActions"]) {
      if (v[k] !== undefined && v[k] !== null && v[k] !== "") values[k] = v[k];
    }
    if (num(v.weeklyBudgetUsd, 0) > 0) values.weeklyBudgetUsd = num(v.weeklyBudgetUsd, 0);
    if (a.goalId && UUID.test(String(a.goalId)) && !values.parentGoalId) values.parentGoalId = a.goalId;
    if (values.parentGoalId) await getRow("goal", values.parentGoalId);
    if (bool(a.dryRun)) return { ok: true, dryRun: true, goalId: null, status: values.status, awaitingSignature, wouldCreate: values };
    const r = un(await sw.app_row_create({ appId: APP, model: "goal", values }));
    const g = r?.row;
    if (!g) throw new Error("create failed: " + JSON.stringify(r).slice(0, 300));
    await event(g, "created", `${values.parentGoalId ? "sub-goal of " + values.parentGoalId.slice(0, 8) + ", " : ""}check ${values.checkKind}, work ${values.workMode}, status ${values.status}${forever ? ", forever (runs every cooldown, no HITL except GATED)" : ""}`);
    await event(g, "oracle", `${pinReason(oracleRef)}${oracleRef.kind === "parity" ? (awaitingSignature ? `; awaiting signature (${oracleRef.signature?.reason}), stays paused until op sign` : `; signed by ${oracleRef.signature?.responder}`) : ""}`);
    if (checkPin?.scope === "agent" && values.ownerAgentId && checkPin.scopeId === values.ownerAgentId) {
      await event(g, "oracle", `judge conflict: owner ${String(values.ownerAgentId).slice(0, 8)} also authors check script ${checkPin.scriptName}; an edit to it applies on the next check (logged as 'check changed vN -> vM', no wait). Prefer a global judge or another owner.`);
    }
    return { ok: true, goalId: g.id, status: g.status, oracle: { path: oracleRef.path, sha256: oracleRef.sha256, kind: oracleRef.kind }, checkPin, awaitingSignature };
  }

  if (a.op === "sign") {
    // A person's approval of the oracle sha256 activates a paused parity goal (I8).
    const g = await getRow("goal", a.goalId);
    const ref = js(g.oracleRef);
    if (!ref || ref.kind !== "parity") return { ok: false, error: "goal has no parity oracle" };
    const r = { ...ref, signatureRequestId: a.requestId ?? ref.signatureRequestId };
    const sg = await signature(r);
    if (!sg.ok) {
      await event(g, "oracle", `signature refused (${a.requestId ?? ref.signatureRequestId ?? "none"}): ${sg.reason}`);
      return { ok: false, error: `signature not valid: ${sg.reason}` };
    }
    r.signature = { ok: true, requestId: sg.requestId, responder: sg.responder, at: now.toISOString() };
    await patch("goal", g.id, { oracleRef: r });
    await event(g, "oracle", `signed: ${sg.requestId} by ${sg.responder}${sg.via ? ` via ${sg.via.channel}` : ""} over sha256=${ref.sha256}`);
    return { ok: true, goalId: g.id, signed: true, status: g.status };
  }

  if (a.op === "rebase-oracle") {
    // A new oracle or judge applies only when a person answers the oracle-change HITL.
    const g = await getRow("goal", a.goalId);
    if (!a.path && !a.judge) throw new Error("rebase-oracle needs path or judge");
    const proposal: any = {};
    if (a.path) {
      const p = await oracle({ action: "pin", path: a.path });
      if (!p.ok) throw new Error(`new oracle invalid: ${(p.errors ?? []).join("; ")}`);
      proposal.oracleRef = { ...(js(g.oracleRef) ?? {}), path: a.path, sha256: p.oracle.sha256, kind: p.oracle.kind, signature: undefined };
    }
    if (a.judge) {
      const p = await oracle({ action: "pin", scriptName: a.judge.scriptName, scope: a.judge.scope ?? "global", ...(a.judge.scope === "agent" && a.judge.scopeId ? { scopeId: a.judge.scopeId } : {}) });
      if (!p.ok) throw new Error(`new judge invalid: ${(p.errors ?? []).join("; ")}`);
      proposal.checkPin = p.checkPin;
      // The judge's args travel with it, so a subgoals or legacy goal can move to a script judge.
      if (a.checkSpec !== undefined) {
        const cs = typeof a.checkSpec === "string" ? JSON.parse(a.checkSpec) : a.checkSpec;
        if (!cs || typeof cs !== "object") throw new Error("checkSpec must be an object");
        proposal.checkKind = "script";
        proposal.checkSpec = { ...cs, scriptName: a.judge.scriptName, scope: a.judge.scope ?? "global", ...(p.checkPin.scope === "agent" && p.checkPin.scopeId ? { scopeId: p.checkPin.scopeId } : {}) };
      }
    }
    const h = un(await sw.app_row_create({ appId: APP, model: "hitl", values: { goalId: g.id, goalTitle: g.title, kind: "oracle-change", question: `Change the oracle of ${g.title}? ${proposal.oracleRef ? `Oracle ${String(js(g.oracleRef)?.sha256 ?? "-").slice(0, 12)} -> ${proposal.oracleRef.sha256.slice(0, 12)} (${a.path}). ` : ""}${proposal.checkPin ? `Judge -> ${proposal.checkPin.scriptName} ${proposal.checkPin.contentHash.slice(0, 12)}${proposal.checkSpec ? ` with ${JSON.stringify(proposal.checkSpec.args ?? {}).slice(0, 300)}` : ""}. ` : ""}continue = accept, stop = cancel the goal.`, options: ["continue", "stop"], status: "open" } }))?.row;
    // Stored whole: a cut proposal fails JSON.parse in op answer, which then applies nothing.
    await event(g, "oracle", `[proposal hitl=${h?.id}] ${JSON.stringify(proposal)}`, Infinity);
    return { ok: true, goalId: g.id, hitlId: h?.id ?? null, proposal };
  }

  if (a.op === "update") {
    // Edit form: only the fields the person filled in change. Blank = keep.
    const g = await getRow("goal", a.goalId);
    const v: any = a.values ?? {};
    // The judge and the oracle never change through an edit (I2): use rebase-oracle.
    for (const k of ["checkSpec", "oracleRef", "checkPin", "checkKind"]) {
      if (v[k] !== undefined && v[k] !== null && v[k] !== "") throw new Error(`${k} cannot be edited; use op rebase-oracle, which asks the requester`);
    }
    const values: any = {};
    const changes: string[] = [];
    const f = bool(v.forever);
    if (f !== undefined && f !== (bool(g.forever) ?? false)) { values.forever = f; changes.push(`forever ${f ? "on" : "off"}`); }
    for (const k of ["cooldownMinutes", "maxIterations", "budgetUsd", "weeklyBudgetUsd", "holdMinutes"]) {
      if (v[k] === undefined || v[k] === null || v[k] === "") continue;
      const n = Number(v[k]);
      if (isNaN(n) || n < 0) throw new Error(`${k} must be a number >= 0`);
      if (n !== num(g[k], NaN)) { values[k] = n; changes.push(`${k} ${g[k] ?? "-"}→${n}`); }
    }
    for (const k of ["briefTemplate", "ownerAgentId", "deadline"]) {
      if (v[k] === undefined || v[k] === null || v[k] === "") continue;
      if (v[k] !== g[k]) { values[k] = v[k]; changes.push(`${k} changed`); }
    }
    // How the goal works (not how it is judged): work mode, model tier, routing.
    if (v.workMode !== undefined && v.workMode !== null && v.workMode !== "") {
      if (!["task", "rpi", "workflow", "none"].includes(v.workMode)) throw new Error("workMode must be task, rpi, workflow or none");
      if (v.workMode === "workflow" && !(v.workflowId ?? g.workflowId)) throw new Error("workMode workflow needs workflowId");
      if (v.workMode !== g.workMode) { values.workMode = v.workMode; changes.push(`workMode ${g.workMode ?? "-"}→${v.workMode}`); }
    }
    if (v.workflowId && v.workflowId !== g.workflowId) { values.workflowId = v.workflowId; changes.push("workflowId changed"); }
    if (v.modelTier !== undefined && v.modelTier !== null && v.modelTier !== "") {
      if (!["smol", "regular", "smart", "ultra"].includes(v.modelTier)) throw new Error("modelTier must be smol, regular, smart or ultra");
      if (v.modelTier !== g.modelTier) { values.modelTier = v.modelTier; changes.push(`modelTier ${g.modelTier ?? "-"}→${v.modelTier}`); }
    }
    if (v.routing !== undefined && v.routing !== null && v.routing !== "") {
      const rt = js(v.routing);
      if (!rt || typeof rt !== "object" || Array.isArray(rt)) throw new Error("routing must be an object");
      for (const k of ["fallback", "avoidAgentIds"]) if (rt[k] !== undefined && !(Array.isArray(rt[k]) && rt[k].every((x: any) => UUID.test(String(x))))) throw new Error(`routing.${k} must be a list of agent ids`);
      const next = { ...(js(g.routing) ?? {}), ...rt };
      if (JSON.stringify(next) !== JSON.stringify(js(g.routing) ?? {})) { values.routing = next; changes.push(`routing ${JSON.stringify(rt).slice(0, 200)}`); }
    }
    // approvedActions: actions the objective needs that goal-tick would otherwise GATE.
    // Blank = keep, "-" = clear.
    if (typeof v.approvedActions === "string" && v.approvedActions.trim() !== "") {
      const t = v.approvedActions.trim();
      const next = t === "-" ? "" : t;
      if (next !== (g.approvedActions ?? "")) { values.approvedActions = next; changes.push(next ? `approvedActions set: ${next.slice(0, 200)}` : "approvedActions cleared"); }
    }
    if (!changes.length) return { ok: true, goalId: g.id, changed: [] };
    values.iterCap = capLabel(values.forever ?? (bool(g.forever) ?? false), num(values.maxIterations ?? g.maxIterations, 3));
    await patch("goal", g.id, values);
    await event(g, "edit", `edited by ${who}: ${changes.join(", ")}`);
    return { ok: true, goalId: g.id, changed: changes };
  }

  if (a.op === "pause" || a.op === "resume" || a.op === "cancel") {
    const g = await getRow("goal", a.goalId);
    if (a.op === "pause") {
      if (["met", "cancelled"].includes(g.status)) return { ok: false, error: `goal is ${g.status}` };
      await patch("goal", g.id, { status: "paused", ...CLEAR });
      await event(g, "pause", `paused (was ${g.status})`);
      for (const k of await kids(g.id)) if (["active", "cooldown"].includes(k.status)) { await patch("goal", k.id, { status: "paused" }); await event(k, "pause", `paused with parent ${g.id.slice(0, 8)}`); }
      return { ok: true, goalId: g.id, status: "paused" };
    }
    if (a.op === "resume") {
      if (["met", "cancelled", "waiting_human"].includes(g.status)) return { ok: false, error: g.status === "waiting_human" ? "answer the open HITL instead" : `goal is ${g.status}` };
      const ref = js(g.oracleRef);
      if (ref?.kind === "parity" && ref.signature?.ok !== true) return { ok: false, error: `parity oracle unsigned (${ref.signature?.reason ?? "no signature"}): op sign with an approval request a person approved` };
      await patch("goal", g.id, { status: "active", nextCheckAt: now.toISOString(), ...CLEAR });
      await event(g, "resume", `resumed (was ${g.status}); next tick checks it`);
      for (const k of await kids(g.id)) if (k.status === "paused") { await patch("goal", k.id, { status: "active", nextCheckAt: now.toISOString() }); await event(k, "resume", `resumed with parent ${g.id.slice(0, 8)}`); }
      return { ok: true, goalId: g.id, status: "active" };
    }
    const ids: string[] = Array.isArray(g.inflightTaskIds) ? g.inflightTaskIds : [];
    for (const t of ids) { try { if (await startedBy(g, t)) await sw.task_cancel({ taskId: t, reason: "goal cancelled" }); } catch { /* may be finished */ } }
    await patch("goal", g.id, { status: "cancelled", ...CLEAR });
    await event(g, "stop", `cancelled by ${who}. Goal stopped, not met: ${leftText(g)}`);
    if (g.status !== "met") await stopNotice(g);
    return { ok: true, goalId: g.id, status: "cancelled" };
  }

  if (a.op === "answer") {
    const h = await getRow("hitl", a.hitlId);
    if (h.status !== "open") return { ok: false, error: "HITL already answered" };
    const g = await getRow("goal", h.goalId);
    const decision = String(a.decision ?? "continue");
    if (!["continue", "stop", "met"].includes(decision)) throw new Error("decision must be continue, stop or met");
    // An oracle-change accept applies its recorded proposal whole or not at all. Load it before
    // the HITL is marked answered, so an unreadable proposal leaves the HITL open and the goal unchanged.
    let recorded: any = undefined;
    if (h.kind === "oracle-change" && decision === "continue") {
      // A refused list throws before anything is answered: it must not fall through to a re-pin.
      const props = (await list("goal_event", { goalId: g.id, kind: "oracle" }, 500))
        .map((e: any): any => String(e.reason ?? "").match(/^\[proposal hitl=([^\]]+)\] ([\s\S]+)$/)).filter((m: any) => m && m[1] === h.id);
      if (props.length) {
        const raw = String(props[props.length - 1][2]);
        let p: any;
        try { p = JSON.parse(raw); } catch (e: any) {
          throw new Error(`oracle-change proposal for hitl ${h.id} cannot be parsed (${raw.length} chars, likely truncated): ${e?.message ?? e}. Nothing applied, HITL stays open; re-run op rebase-oracle to record a new proposal`);
        }
        const bad = p && typeof p === "object" && !Array.isArray(p) ? Object.keys(p).filter((k) => !["oracleRef", "checkPin", "checkKind", "checkSpec"].includes(k)) : null;
        if (!p || typeof p !== "object" || Array.isArray(p) || !Object.keys(p).length || bad?.length) {
          throw new Error(`oracle-change proposal for hitl ${h.id} is not a valid proposal${bad?.length ? ` (unknown keys ${bad.join(", ")})` : ""}. Nothing applied, HITL stays open`);
        }
        recorded = p;
      }
    }
    const addI = num(a.addIterations, 0);
    const addB = num(a.addBudgetUsd, 0);
    const addD = num(a.addDays, 0);
    await patch("hitl", h.id, { status: "answered", decision, answer: a.answer ?? `${decision}${addI ? ` +${addI} iterations` : ""}${addB ? ` +$${addB}` : ""}${addD ? ` +${addD}d` : ""}`, answeredBy: who, answeredAt: now.toISOString() });
    if (decision === "stop") {
      await patch("goal", g.id, { status: "cancelled", ...CLEAR });
      await event(g, "answer", `stop (${who})${a.answer ? ": " + a.answer : ""}`);
      await event(g, "stop", `stopped by HITL answer. Goal stopped, not met: ${leftText(g)}`);
      await stopNotice(g);
      return { ok: true, goalId: g.id, status: "cancelled" };
    }
    if (h.kind === "oracle-change" || h.kind === "accept") {
      // Only a person may change the judge or accept a manual item (I5, I8).
      if (!isUser()) {
        await patch("hitl", h.id, { status: "open", decision: null, answer: null, answeredBy: null, answeredAt: null });
        return { ok: false, error: `${h.kind} HITL needs a person (caller kind ${a.caller?.kind ?? "unknown"})` };
      }
    }
    if (h.kind === "oracle-change" && decision === "continue") {
      // Accept: apply the recorded proposal (loaded above), else, when none was recorded
      // (a drift HITL from goal-tick), re-pin to what is live now.
      let proposal: any = recorded ?? null;
      if (!proposal) {
        proposal = {};
        const ref = js(g.oracleRef);
        if (ref?.path && ref.path !== "inline") { const p = await oracle({ action: "pin", path: ref.path }); if (!p.ok) throw new Error(`re-pin failed: ${(p.errors ?? []).join("; ")}`); proposal.oracleRef = { ...ref, sha256: p.oracle.sha256 }; }
        const pin = js(g.checkPin);
        if (pin?.scriptName) { const p = await oracle({ action: "pin", scriptName: pin.scriptName, scope: pin.scope, scopeId: pin.scopeId }); if (p.ok) proposal.checkPin = p.checkPin; }
      }
      // A parity oracle stays gated by its signature: accepting a judge change never activates an unsigned goal (I8).
      const finalRef = proposal.oracleRef ?? js(g.oracleRef);
      const unsigned = finalRef?.kind === "parity" && finalRef.signature?.ok !== true;
      const values: any = { status: unsigned ? "paused" : "active", sameReasonStreak: 0, nextCheckAt: now.toISOString(), ...CLEAR };
      if (proposal.oracleRef) values.oracleRef = proposal.oracleRef;
      if (proposal.checkPin) values.checkPin = proposal.checkPin;
      if (proposal.checkKind) values.checkKind = proposal.checkKind;
      if (proposal.checkSpec) values.checkSpec = proposal.checkSpec;
      const row = await patch("goal", g.id, values);
      const missing = Object.keys(proposal).filter((k) => row[k] === undefined || row[k] === null);
      if (missing.length) throw new Error(`oracle change for hitl ${h.id} did not apply ${missing.join(", ")}; goal ${g.id} needs a manual check`);
      if (proposal.oracleRef) await event(g, "oracle", `${pinReason(proposal.oracleRef)}; accepted by ${who}`);
      if (proposal.checkPin) await event(g, "oracle", `judge re-pinned by ${who}: ${proposal.checkPin.scriptName} ${proposal.checkPin.contentHash}${proposal.checkSpec ? ` (checkKind script, spec ${JSON.stringify(proposal.checkSpec).slice(0, 300)})` : ""}`);
      await event(g, "answer", `oracle change accepted (${who})${unsigned ? "; parity oracle unsigned, stays paused until op sign then resume" : ""}`);
      return { ok: true, goalId: g.id, status: values.status, repinned: Object.keys(proposal) };
    }
    if (decision === "met") {
      const hm = num(g.holdMinutes, 0);
      if (hm > 0) {
        const next = new Date(now.getTime() + hm * 60000);
        await patch("goal", g.id, { status: "holding", lastVerdict: "met", lastReason: `marked met by ${who}`, heldSince: now.toISOString(), nextCheckAt: next.toISOString(), ...CLEAR });
        await event(g, "answer", `met (${who})`);
        await event(g, "hold", `marked met by ${who}, holding: re-check every ${hm} min`);
      } else {
        await patch("goal", g.id, { status: "met", lastVerdict: "met", lastReason: `marked met by ${who}`, ...CLEAR });
        await event(g, "answer", `met (${who})`);
        await event(g, "met", `marked met by ${who}`);
      }
      if (g.parentGoalId) {
        try { await sw.script_run({ name: "goal-tick", scope: "global", args: { lane: a.lane, goalId: g.parentGoalId, force: true } }); } catch { /* next tick */ }
      }
      return { ok: true, goalId: g.id, status: hm > 0 ? "holding" : "met" };
    }
    const iters = num(g.iterations, 0);
    let maxI = num(g.maxIterations, 3) + addI;
    if (maxI <= iters && addI === 0) maxI = iters + 1;
    const values: any = { status: "active", maxIterations: maxI, iterCap: capLabel(bool(g.forever) ?? false, maxI), budgetUsd: num(g.budgetUsd, 5) + addB, sameReasonStreak: 0, nextCheckAt: now.toISOString(), ...CLEAR };
    if (addD) {
      const base = g.deadline && new Date(g.deadline) > now ? new Date(g.deadline) : now;
      values.deadline = new Date(base.getTime() + addD * 86400000).toISOString();
    }
    await patch("goal", g.id, values);
    await event(g, "answer", `continue (${who}): maxIterations ${g.maxIterations}→${maxI}, budget $${num(g.budgetUsd, 5)}→$${values.budgetUsd}${addD ? `, deadline +${addD}d` : ""}`);
    await event(g, "resume", "resumed by HITL answer; next tick checks it");
    return { ok: true, goalId: g.id, status: "active", maxIterations: maxI, budgetUsd: values.budgetUsd };
  }
  throw new Error(`unknown op ${a.op}`);
}

