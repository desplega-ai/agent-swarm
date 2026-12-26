import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";

export const argsSchema = z.object({
  goalId: z.string().optional(),
  force: z.boolean().optional(),
  // dryRun: writes, dispatches, cancels and posts nothing; returns would-send notifications.
  //   no goalId        -> full dry tick over live goals.
  //   goalId+simulate  -> dry processGoal for that goal (goalOverride merged over the row).
  //   goalId only      -> settle-only preview (v7 behaviour).
  // "on"/"off" is the workflow input form (workflow inputs are strings).
  dryRun: z.union([z.boolean(), z.enum(["on", "off"])]).optional(),
  // dryRun only: force the check verdict and/or the settled work output.
  simulate: z.object({
    verdict: z.enum(["met", "not_met", "error", "pending"]).optional(),
    reason: z.string().optional(),
    output: z.string().optional(),
    // Force the failure class of the simulated settlement (refusal | infra | product).
    failure: z.enum(["refusal", "infra", "product"]).optional(),
  }).optional(),
  // dryRun only: settle these task ids instead of the row's inflightTaskIds.
  inflightTaskIds: z.array(z.string()).optional(),
  // dryRun settle preview only (v21): see deferred task chains as they stood at this ISO time.
  asOf: z.string().optional(),
  // renderBrief (needs goalId): return the task brief(s) the next dispatch would send,
  // writes and dispatches nothing. goalOverride merges over the row for the render only.
  renderBrief: z.boolean().optional(),
  goalOverride: z.record(z.string(), z.any()).optional(),
  // Install settings, passed on to goal-actions and goal-oracle. The goal-driver workflow fills them from its inputs.
  lane: z.object({
    // The Goals app that holds the goal, goal_event and hitl rows.
    appId: z.string(),
    // Dashboard base URL for links in Slack text and requests. Empty: no links (the text names the place instead).
    appUrl: z.string().optional(),
    // Slack user id that gets the bot DM questions and the one-click card. Empty: no DM.
    dmUserId: z.string().optional(),
    // Swarm user id that answers one-click requests. Empty: questions go out as plain DMs only.
    personUserId: z.string().optional(),
    // agent-fs location of file oracles (goal-oracle). Empty: inline oracles only.
    agentFsLiveUrl: z.string().optional(),
    agentFsOrgId: z.string().optional(),
    agentFsDriveId: z.string().optional(),
    // Check scripts a goal may name besides goal-check-*: comma-separated names (or a list).
    // A goal row is app data any app user can write, and its check runs as goal-tick's agent.
    checkScripts: z.union([z.string(), z.array(z.string())]).optional(),
    // "on" allows checkKind sql (one SELECT run with goal-tick's db_query access). Default off.
    sqlChecks: z.union([z.boolean(), z.string()]).optional(),
  }).optional(),
  // Set by the app action runner (never by the caller) when a Goals app button runs this script.
  app: z.object({ id: z.string() }).passthrough().optional(),
});

// Set from args.lane at the start of each run (every run evaluates the module afresh).
let APP = "";
let BASE = "";
let DM_USER = "";
let PERSON = "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL = ["completed", "failed", "cancelled", "superseded"];
const BAD = ["failed", "cancelled", "superseded"];
const RUN_TERMINAL = ["completed", "failed", "cancelled", "skipped"];
// No lane.appUrl: no link at all, never a guessed host (a self-hosted install has its own dashboard).
const pageOf = (g: any) => (BASE ? `${BASE}/apps/${APP}/p/detail?goalId=${encodeURIComponent(String(g.id))}` : "");
// A Slack link, or the bare text when there is no URL.
const slackLink = (url: string, text: string) => (url ? `<${url}|${text}>` : text);
// v18: a goal without a Slack thread asks the configured person (lane.dmUserId) in a bot DM
// (the global SLACK_BOT_TOKEN binding; slack_post is lead-only).
// shortcut: one person per install, upgrade to a per-goal notify target column when a second person owns goals.
// v19: every wait is a native approval request (one-click buttons in Slack, form on the dashboard).
// The goal-ask workflow's human-in-the-loop node posts the card into that person's bot DM: an agent-created
// request may not notify Slack (lead-only), a workflow HITL node may.
const ASK_WF_NAME = "goal-ask";
const REQ_URL = (id: string) => (BASE ? `${BASE}/approval-requests/${id}` : "");
// A request expires after 3 days unanswered (goal-ask timeout); it is asked again once, then the question stays on the goal page.
const ASK_MAX_TRIES = 2;
// Slack shows one button per option up to 5; more options send the person to the dashboard.
type AskOpt = { value: string; label: string };
// A question for a person, rendered for Slack and for the goal page.
type Ask = { what: string; need: string; options: string[]; how?: string };
// A run of wait iterations (no allowed action, dependency busy) may last this long
// before the goal asks a person.
const MAX_WAIT_MIN = 1440;
// I5: refusals and infra failures reroute and refund the iteration, at most this often per episode.
const MAX_REFUNDS = 2;
// The judge saw no finished CI run on the head it checks (mission-check: "CI for head <sha> still <status>").
// shortcut: matches the judge's reason text, upgrade to a structured ciPending flag in the judge's result.
const CI_PENDING = /\bCI for head [0-9a-f]{7,40} still (queued|in_progress|pending|waiting|requested)\b/i;
// A CI-pending wait longer than this falls through to a normal dispatch, so stuck CI gets a worker.
const MAX_CI_WAIT_MIN = 120;
// A gate HITL that asks to merge PRs, e.g. "merge PR #9", "merge owner/repo#9" or a pull URL.
const PR_REF = /(?:github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+))|(?:([\w.-]+\/[\w.-]+)?#(\d+))/g;
const TIERS = ["smol", "regular", "smart", "ultra"];
// shortcut: regex classifier; unknown text counts as product (it uses an iteration, no HITL); upgrade to a structured failureClass in task output when workers emit one.
const REFUSAL = /scope.?ceiling|boundary|cannot be performed by this worker|Reassign|not authori[sz]ed/i;
const INFRA = /superseded|timed? ?out|timeout|CHECK_UNAVAILABLE|GITHUB_ERROR/i;
function classify(text: string): "refusal" | "infra" | "product" {
  const t = String(text ?? "");
  // A refusal means nothing was merged: an output that reports a merge is product work.
  if (REFUSAL.test(t) && !/\bmerged (PR|pull request|#\d+)/i.test(t)) return "refusal";
  if (INFRA.test(t)) return "infra";
  return "product";
}

type Verdict = { verdict: "met" | "not_met" | "error" | "pending"; reason: string; score?: number | null; items?: any[] };
// Oracle result from goal-oracle evaluate (rows with oracleRef only).
type Oracle = { verdict: Verdict["verdict"]; reason: string; hitlKind: string | null; coverage: string | null; gaps: any[] | null; inCount?: number; passCount?: number; unmet?: string[]; unverified?: string[]; deferred?: string[]; missing?: string[]; manual?: string[]; parent?: any };

// pg-port 2026-11: db_query dialect, read once per run. "sqlite" sends the original SQL unchanged.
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
// pg-port 2026-11: timestamptz read back as the ISO text SQLite stores (parseDate and later params rely on it).
const PG_ISO = (col: string, alias: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${alias}"`;
function un(r: any): any {
  let p = r;
  for (let i = 0; i < 3 && p && typeof p === "object" && "data" in p && p.data !== undefined && !Array.isArray(p) && !("rows" in p) && !("row" in p); i++) p = p.data;
  return p;
}
// app_row_get: the row, or null only when the tool confirms the row is gone ("Row not found.").
// Any other failure (a 503, a refusal, a missing app) throws: a failed read is never a deletion.
function rowOrNull(r: any, what: string): any {
  const p = un(r);
  if (p?.row) return p.row;
  const msg = String(r?.message ?? p?.message ?? "");
  if (r?.success === false && (r?.status ?? 200) === 200 && /^Row not found\.?$/.test(msg)) return null;
  throw new Error(`${what} read failed: ${JSON.stringify(r).slice(0, 300)}`);
}
// app_rows_list: the rows, or a throw. A refused list is never "no rows".
function rowsOrThrow(r: any, what: string): any[] {
  const p = un(r);
  if (Array.isArray(p?.rows)) return p.rows;
  throw new Error(`${what} list failed: ${JSON.stringify(r).slice(0, 300)}`);
}
function parseDate(s: any): Date | null {
  if (!s) return null;
  let t = String(s);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(t)) t = t.replace(" ", "T") + (/[zZ+]/.test(t.slice(19)) ? "" : "Z");
  const d = new Date(t);
  return isNaN(d.getTime()) ? null : d;
}
function bcn(d: Date): string {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
  } catch {
    return d.toISOString();
  }
}
function arr(v: any): string[] {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string" && UUID.test(x));
  if (typeof v === "string" && v.trim().startsWith("[")) {
    try { return arr(JSON.parse(v)); } catch { return []; }
  }
  return [];
}
function spec(g: any): any {
  const s = g.checkSpec;
  if (typeof s === "string") { try { return JSON.parse(s); } catch { return {}; } }
  return s ?? {};
}
function num(v: any, d: number): number {
  const n = Number(v);
  return v === null || v === undefined || v === "" || isNaN(n) ? d : n;
}
// forever = standing goal: no lifetime iteration/budget stop, never asks a person
// except for a GATED step. The weekly cap is its only cost limit.
function isForever(g: any): boolean {
  return g.forever === true || g.forever === "true" || g.forever === 1;
}
function capLabel(g: any): string {
  return isForever(g) ? "∞" : String(num(g.maxIterations, 3));
}
// Rules line of every task brief. approvedActions (per goal, set by a person) lists
// actions the objective needs that would otherwise be GATED, e.g. filing public issues.
const V8_RULES = "Rules: do one focused step toward the objective. Never merge a PR, post publicly or to a customer, or make a payment. If the next step needs one of those, stop and end your output with one line `GATED: <what needs approval>`.";
const SKIP = "A step the objective forbids is skipped, never GATED: do the next allowed step.";
const SUMMARY = "End with a short summary and evidence links.";
const WAIT = "If you take no action this iteration because an approved dependency is still running or no allowed action exists, the FIRST line of your output must be exactly `no allowed action: <what you waited on>`; the goal then waits a cooldown without spending an iteration.";
function rulesLine(g: any): string {
  const approved = typeof g.approvedActions === "string" ? g.approvedActions.trim() : "";
  const gate = approved
    ? `Rules: do one focused step toward the objective. Approved for this goal, do it without asking: ${approved}${/[.!?]$/.test(approved) ? "" : "."} Never merge a PR, make a payment, post to a customer, or take any other public action; if the next step needs one, stop and end your output with one line \`GATED: <what needs approval>\`.`
    : V8_RULES;
  return `${gate} ${SKIP} ${WAIT} ${SUMMARY}`;
}
// v22: workers drift from the exact first-line token. A no-op is (a) the wait token on any
// line of its own, or (b) a first line that says in plain English that nothing was changed
// and names no change made ("..., so I changed nothing.").
// shortcut: English phrase list; upgrade to a structured `noop: true` field in task output when workers emit one.
const NOOP_EN = /\b(?:I|we)\s+(?:changed|did|made|opened|shipped|touched|pushed)\s+nothing\b|\b(?:I|we)\s+(?:made|opened|pushed)\s+no\s+(?:changes?|PRs?|commits?)\b|\bno\s+(?:code\s+)?changes?\s+(?:were\s+|was\s+)?(?:made|needed)\b|\b(?:I|we)\s+took\s+no\s+action\b|\bnothing\s+(?:left\s+)?to\s+(?:do|fix|change)\b/i;
const DID_WORK = /\b(?:I|we)\s+(?:opened|pushed|created|filed|fixed|added|updated|wrote|committed|merged|shipped|changed\s+(?!\s|nothing))|\bopened\s+(?:a\s+)?(?:PR|pull)|\bPR\s*#\d+\s+(?:opened|created)\b/i;
function mdLine(l: string): string {
  return l.trim().replace(/^[>#\-\s]+/, "").replace(/[*_`]+/g, "").trim();
}
function waitLine(output: any): string | null {
  const lines = String(output ?? "").split("\n").map(mdLine).filter(Boolean);
  const tok = lines.find((l) => /^(no allowed action:|deferred to goal)/i.test(l));
  if (tok) return tok.slice(0, 300);
  const first = lines[0] ?? "";
  return NOOP_EN.test(first) && !DID_WORK.test(first) ? `no allowed action: ${first}`.slice(0, 300) : null;
}
// Slack text: one line, ISO times shown in Europe/Madrid.
function clean(s: any): string {
  return String(s ?? "")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/g, (m) => { const d = new Date(m); return isNaN(d.getTime()) ? m : bcn(d); })
    .replace(/\s+/g, " ").trim();
}
function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
// waitState = { since, count, last } while a run of wait iterations is open, else null.
function waitOf(g: any): any {
  let w = g.waitState;
  if (typeof w === "string") { try { w = JSON.parse(w); } catch { w = null; } }
  return w && typeof w === "object" && w.since ? w : null;
}
function titleOf(g: any): string {
  return clean(g.title ?? g.id).replace(/[.\s]+$/, "");
}
function cadence(g: any): string {
  const cd = num(g.cooldownMinutes, 0);
  if (cd === 1440) return "runs daily";
  if (cd > 0 && cd % 1440 === 0) return `runs every ${cd / 1440} days`;
  if (cd > 0 && cd % 60 === 0) return `runs every ${cd / 60} h`;
  return cd > 0 ? `runs every ${cd} min` : "runs continuously";
}
// Check text without the internal prefix ("0/1 oracle items pass; 1 unmet: objective. Judge: ").
function plain(s: any): string {
  let t = clean(s);
  const m = t.match(/^\d+\/\d+ oracle items pass[^]*?\. Judge: ([^]*)$/);
  if (m) t = m[1] ?? t;
  return t.replace(/\boracle items?\b/gi, "checks").replace(/\boracle\b/gi, "acceptance list").replace(/\bHITL\b/g, "decision").replace(/\bepisodes?\b/gi, "round").replace(/[.\s]+$/, "");
}
function sentence(s: string): string {
  const t = s.trim();
  return /[.!?:]$/.test(t) ? t : `${t}.`;
}
const HOW_ANSWER = "press one of the buttons on the request in your Slack DM, or open it from this page. The Answer box below still works too.";
const HOW_WAIT = "nothing to answer if that is fine. To change it, press a button on the request in your Slack DM, or use the buttons on this page.";
// v18 wording, kept for the plain DM sent only when the native request cannot be created.
const HOW_ANSWER_DM = "pick that decision (continue, met or stop) in the Answer box on the goal page, or reply to this message with your choice.";
const HOW_WAIT_DM = "nothing to answer if that is fine. To change it, use the buttons on the goal page, or reply to this message.";
function isAskObj(v: any): v is Ask {
  return !!v && typeof v === "object" && typeof v.what === "string" && typeof v.need === "string" && Array.isArray(v.options);
}
// Slack mrkdwn (blank line between blocks) or plain text for the goal page.
function askText(g: any, q: Ask, slack: boolean): string {
  const title = titleOf(g);
  const opts = q.options.map((o) => `${slack ? "•" : "-"} ${o}`).join("\n");
  const how = slack ? (q.how === HOW_WAIT ? HOW_WAIT_DM : q.how && q.how !== HOW_ANSWER ? q.how : HOW_ANSWER_DM) : (q.how ?? HOW_ANSWER);
  if (!slack) return [`What happened: ${sentence(q.what)}`, `What you need to do: ${sentence(q.need)}`, `Options:\n${opts.replace(/\*/g, "")}`, `How to answer: ${how}`].join("\n\n");
  return [
    `:raising_hand: *${slackLink(pageOf(g), title.replace(/[<>|]/g, ""))}* needs you`,
    `*What happened:* ${sentence(q.what)}`,
    `*What you need to do:* ${sentence(q.need)}`,
    `*Options:*\n${opts}`,
    `*How to answer:* ${how.replace("the goal page", `the ${slackLink(pageOf(g), "goal page")}`)}`,
  ].join("\n\n");
}
// A stop reason in plain words ("iterations 10/10 used" -> "it used 10 of its 10 tries").
function stopWords(x: string): string {
  let m = x.match(/^iterations (\d+)\/(\d+) used/);
  if (m) return `it used ${m[1]} of its ${m[2]} tries`;
  m = x.match(/^budget (\$[\d.]+)\/(\$[\d.]+) spent/);
  if (m) return `it spent ${m[1]} of its ${m[2]} budget`;
  m = x.match(/^weekly spend (\$[\d.]+)\/(\$[\d.]+)/);
  if (m) return `it spent ${m[1]} of its ${m[2]} weekly cap`;
  m = x.match(/^deadline (.+) passed/);
  if (m) return `its deadline (${m[1]}) passed`;
  if (/^same reason/.test(x)) return "the last checks all gave the same result";
  return x;
}
// Plain question for a HITL kind. `detail` is the internal question text.
function askFor(kind: string, detail: string, g: any, extra: { stops?: string[]; reading?: string } = {}): Ask {
  const reading = clip(plain(extra.reading ?? g.lastReason ?? "no reading yet"), 350);
  const d = plain(detail);
  const keep = "*continue*: keep going (add tries or budget in the Answer box if it needs more room)";
  const done = "*met*: accept it as done";
  const stop = "*stop*: archive the goal";
  switch (kind) {
    case "gate": {
      const step = d.replace(/^Gated step needs approval:\s*/i, "");
      if (/\bmerg/i.test(step)) return { what: `A worker opened a change and stopped, because merging it needs a person: ${step}`, need: "Review and merge the PR if you agree. The goal resumes by itself once it is merged", options: ["Merge the PR: nothing else to do, the goal resumes on its own", "*continue*: let the goal go on without merging", stop] };
      return { what: `A worker stopped before a step it may not take on its own: ${step}`, need: "Say whether the worker may take that step", options: ["*continue*: approve the step and go on", stop, done] };
    }
    case "exhausted": {
      const s = extra.stops ?? [];
      const weekly = s.some((x) => /^weekly spend/.test(x));
      const cap = num(g.weeklyBudgetUsd, 0) || num(g.budgetUsd, 5);
      return {
        what: `It stopped before reaching its target${s.length ? `: ${s.map(stopWords).join(", and ")}` : ", out of tries or budget"}. Latest reading: ${reading}`,
        need: "Decide whether it gets more room, counts as done, or stops",
        options: [weekly ? `Raise the weekly cap to $${Math.ceil(cap * 1.5)} (edit the goal), then *continue*` : `*continue*: keep going (for example +5 tries and +$${Math.max(5, Math.ceil(num(g.budgetUsd, 5) / 2))} in the Answer box)`, done, stop],
      };
    }
    case "stuck":
      return { what: `Workers made no progress: the last checks all gave the same result (${reading})`, need: "Decide whether it is worth another try", options: [keep, done, stop] };
    case "error":
      return { what: `Its check failed 3 times in a row, so the goal cannot tell where it stands: ${d.replace(/^(Holding )?check failed 3 times running:\s*/i, "")}`, need: "Fix the check (or ask a worker to), then let it go on, or stop the goal", options: ["*continue*: re-check now and go on", stop] };
    case "unstable":
      return { what: `It reached its target, then slipped back again several times in 7 days. Latest reading: ${reading}`, need: "Decide whether to keep fixing it", options: [keep, done, stop] };
    case "manual":
      return { what: "This goal has no automatic check, so a person says when it is done", need: "Say whether it is done", options: [done, "*continue*: not yet, keep going", stop] };
    case "accept":
      return { what: `Everything else passes. Some items can only be accepted by a person: ${d.replace(/^Accept the manual oracle items\?\s*/i, "").replace(/\. Everything else passes[^]*$/, "")}`, need: "Accept those items, or say what is missing", options: ["*met*: accept them, the goal is done", "*continue*: not yet, keep working", stop] };
    case "oracle-change":
      if (/check script changed/i.test(detail)) return { what: `Its check script was edited, and the old rules froze the goal until someone accepted the edit. Those rules are gone now (the timeline records each check change instead). Latest reading with the edited check: ${reading}`, need: "Decide whether the goal goes on with the edited check", options: ["*continue*: go on with the edited check", done, stop, "A different target: reply with it, if the edited check measures differently"] };
      return { what: `The acceptance list this goal must satisfy changed since it was approved (${d})`, need: "Decide whether the goal goes on with the changed list", options: ["*continue*: accept the changed list and go on", stop] };
    default:
      return { what: d || "The goal stopped and asked for a person", need: "Decide how the goal goes on", options: [keep, done, stop] };
  }
}

// v19: the concrete choices of a wait, as one-click options. value is what goal-tick applies:
// continue[:tries[:usd]], met, stop (goal-actions op answer); ok, now, pause, cap:<usd> (cap and backoff waits).
function hitlOpts(kind: string, question: string, allowed: string[], g: any): AskOpt[] {
  const ok = (d: string) => !allowed.length || allowed.includes(d);
  const addB = Math.max(5, Math.ceil(num(g.budgetUsd, 5) / 2));
  let cont = "Keep going: +3 tries";
  let contV = "continue:3:0";
  if (kind === "exhausted") { cont = `Keep going: +5 tries and +$${addB} budget`; contV = `continue:5:${addB}`; }
  else if (kind === "oracle-change") { cont = /check script changed/i.test(question) ? "Go on with the edited check" : "Accept the changed list and go on"; contV = "continue"; }
  else if (kind === "gate") { cont = /\bmerg/i.test(question) ? "Go on without merging" : "Approve the step and go on"; contV = "continue"; }
  else if (kind === "error") { cont = "Re-check now and go on"; contV = "continue"; }
  else if (kind === "policy") { cont = "Keep it running weekly"; contV = "continue"; }
  else if (kind === "manual" || kind === "accept") { cont = "Not done yet, keep going"; contV = "continue"; }
  const met: AskOpt = { value: "met", label: kind === "accept" ? "Accept them: the goal is done" : "It is done: mark it met" };
  const c: AskOpt = { value: contV, label: cont };
  const stop: AskOpt = { value: "stop", label: "Archive the goal" };
  const order = kind === "manual" || kind === "accept" ? [met, c, stop] : [c, met, stop];
  return order.filter((o) => ok(o.value.split(":")[0] ?? ""));
}
function capOpts(next: string, cap: number): AskOpt[] {
  return [
    { value: "ok", label: `Fine, wait: it resumes on ${next}` },
    { value: `cap:${Math.ceil(cap * 1.5)}`, label: `Raise the weekly cap to $${Math.ceil(cap * 1.5)} and go on now` },
    { value: "pause", label: "Pause the goal" },
    { value: "stop", label: "Archive the goal" },
  ];
}
function backoffOpts(next: string): AskOpt[] {
  return [
    { value: "ok", label: `Fine, it retries on ${next}` },
    { value: "now", label: "Check it again now" },
    { value: "pause", label: "Pause the goal" },
    { value: "stop", label: "Archive the goal" },
  ];
}
function stars(s: string): string {
  return s.replace(/\*/g, "");
}

export default async function (args: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  // As an app action (Run tick now, Check now) any app user picks the input, and the run acts as this
  // script's agent. Only goalId and force count: the preview args read any task's output, and a lane
  // turns on check scripts or SQL checks. The lane is the runner-set app.id, with every option off.
  const a: NonNullable<typeof args> = args?.app?.id
    ? { app: args.app, goalId: args.goalId, force: args.force, lane: { appId: String(args.app.id) } }
    : (args ?? {});
  const lane = a.lane;
  if (!lane?.appId) return { ok: false, error: "lane.appId missing: set the goal-driver workflow's appId input to the Goals app id" };
  APP = lane.appId;
  const appUrl = String(lane.appUrl ?? "").trim().replace(/\/+$/, "");
  BASE = /^https?:\/\/[^\s<>|]+$/i.test(appUrl) ? appUrl : "";
  DM_USER = lane.dmUserId ?? "";
  PERSON = lane.personUserId ?? "";
  const sw: any = ctx.swarm;
  const now = new Date();
  const out: any[] = [];
  const parents = new Set<string>();
  // Full dry mode: every write, dispatch, cancel and Slack call is recorded, not made.
  const dryRun = a.dryRun === true || a.dryRun === "on";
  const dry = dryRun && (!a.goalId || !!a.simulate);
  const writes: any[] = [];
  const notes: any[] = [];
  const claimed = new Set<string>();
  const gates: any[] = [];
  const asks: any[] = [];
  const natives: any[] = [];

  async function q(sql: string, params: any[] = []): Promise<any[]> {
    const r: any = await sw.db_query({ sql, params });
    const p = un(r);
    if (!p || !Array.isArray(p.columns)) throw new Error("db_query failed: " + JSON.stringify(r).slice(0, 300));
    return p.rows.map((row: any[]) => Object.fromEntries(p.columns.map((c: string, i: number) => [c, row[i]])));
  }
  async function rows(model: string, equals: any): Promise<any[]> {
    return rowsOrThrow(await sw.app_rows_list({ appId: APP, model, equals, limit: 1000 }), model);
  }
  // null = the goal row is confirmed gone; a failed read throws.
  async function getGoal(id: string): Promise<any> {
    return rowOrNull(await sw.app_row_get({ appId: APP, model: "goal", rowId: id }), `goal ${id}`);
  }
  async function patch(g: any, values: any): Promise<any> {
    if (dry) { writes.push({ goalId: g.id, patch: values }); return { ...g, ...values }; }
    const r = un(await sw.app_row_patch({ appId: APP, model: "goal", rowId: g.id, values }));
    if (!r?.row) throw new Error("goal patch failed: " + JSON.stringify(r).slice(0, 300));
    return r.row;
  }
  async function event(g: any, kind: string, e: any = {}) {
    if (dry) { writes.push({ goalId: g.id, event: kind, ...e }); return; }
    await sw.app_row_create({ appId: APP, model: "goal_event", values: { goalId: g.id, goalTitle: g.title, kind, actor: "goal-tick", ...e } });
  }
  // One Slack reply per transition per episode, deduped by a `notified` goal_event whose
  // reason starts with `[key]`. The event is claimed before the reply, so a crash after
  // the claim drops a message instead of doubling it. A refused reply never fails the tick.
  // Bot DM to DM_USER through the SLACK_BOT_TOKEN binding (the header is injected at egress).
  async function slackApi(method: string, body: any): Promise<any> {
    const r = await ctx.stdlib.fetch(`https://slack.com/api/${method}`, { method: "POST", headers: { Authorization: "Bearer [REDACTED:SLACK_BOT_TOKEN]", "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });
    try { return await r.json(); } catch { return { ok: false, error: `http_${r.status}` }; }
  }
  // threadTs: reply in a thread of the goal's bot DM channel instead of a new DM message.
  async function dm(g: any, text: string, threadTs?: string): Promise<{ err: string | null; ts: string | null; via: string }> {
    const channel = threadTs ? String(g.slackChannelId ?? "") : DM_USER;
    if (!channel) return { err: "no lane.dmUserId configured", ts: null, via: "dm" };
    const j = await slackApi("chat.postMessage", threadTs ? { channel, thread_ts: threadTs, text, unfurl_links: false, unfurl_media: false } : { channel, text, unfurl_links: false, unfurl_media: false });
    return j?.ok ? { err: null, ts: String(j.ts), via: threadTs ? `dm thread ${j.channel ?? channel}/${threadTs}` : `dm ${j.channel ?? channel}` } : { err: `chat.postMessage: ${j?.error ?? "failed"}`, ts: null, via: "dm" };
  }
  // toDm: a question for a person. It goes to the goal's Slack thread when it has one and to
  // the configured person's DM otherwise (or when the thread reply is refused). met/slipped stay thread-only.
  async function notify(g: any, transition: string, key: string, text: string, toDm = false): Promise<void> {
    const tag = `[${key}]`;
    const rec: any = { goalId: g.id, transition, key, text };
    notes.push(rec);
    const thread = !!g.slackTaskId && UUID.test(String(g.slackTaskId));
    if (!thread && !toDm && !(g.slackChannelId && g.slackThreadTs)) { rec.result = "no-thread"; return; }
    let seen = claimed.has(key);
    if (!seen) seen = (await rows("goal_event", { goalId: g.id, kind: "notified" })).some((e) => String(e.reason ?? "").startsWith(tag));
    if (seen) { rec.result = "deduped"; return; }
    claimed.add(key);
    if (!thread && !toDm) {
      rec.result = "skipped: no slackTaskId";
      await event(g, "notified", { reason: `${tag} skipped: goal has a Slack thread but no slackTaskId. ${text}`.slice(0, 500) });
      return;
    }
    if (thread) rec.slackTaskId = g.slackTaskId;
    if (dry) { rec.result = thread ? "would-send" : `would-dm ${DM_USER || "(no dmUserId)"}`; return; }
    if (!thread) {
      let evId0: string | null = null;
      try {
        evId0 = un(await sw.app_row_create({ appId: APP, model: "goal_event", values: { goalId: g.id, goalTitle: g.title, kind: "notified", actor: "goal-tick", reason: `${tag} sending dm: ${text}`.slice(0, 500) } }))?.row?.id ?? null;
      } catch (e: any) { rec.result = `not sent: claim event failed: ${String(e?.message ?? e).slice(0, 200)}`; return; }
      if (!evId0) { rec.result = "not sent: claim event returned no row"; return; }
      let d: { err: string | null; ts: string | null; via: string };
      try { d = await dm(g, text); } catch (e: any) { d = { err: String(e?.message ?? e).slice(0, 200), ts: null, via: "dm" }; }
      rec.result = d.err ? `refused: ${d.err}` : `sent (${d.via})`;
      if (d.ts) rec.messageTs = d.ts;
      try { await sw.app_row_patch({ appId: APP, model: "goal_event", rowId: evId0, values: { reason: `${tag} ${d.err ? `refused: ${d.err}` : `sent ${d.via}${d.ts ? ` ts=${d.ts}` : ""}`}: ${text}`.slice(0, 500) } }); } catch { /* the claim already dedupes */ }
      return;
    }
    let evId: string | null = null;
    try {
      const ev = un(await sw.app_row_create({ appId: APP, model: "goal_event", values: { goalId: g.id, goalTitle: g.title, kind: "notified", actor: "goal-tick", taskId: g.slackTaskId, reason: `${tag} sending: ${text}`.slice(0, 500) } }));
      evId = ev?.row?.id ?? null;
    } catch (e: any) {
      rec.result = `not sent: claim event failed: ${String(e?.message ?? e).slice(0, 200)}`;
      return;
    }
    if (!evId) { rec.result = "not sent: claim event returned no row"; return; }
    let err: string | null = null;
    let ts: string | null = null;
    try {
      const r: any = await sw.slack_reply({ taskId: g.slackTaskId, message: text });
      const d: any = un(r);
      const failed = r?.success === false || r?.isError === true || d?.success === false || d?.isError === true || typeof d?.error === "string";
      if (failed) err = String(d?.message ?? d?.error ?? r?.message ?? JSON.stringify(r)).slice(0, 200);
      ts = d?.messageTs ?? r?.messageTs ?? null;
    } catch (e: any) {
      err = String(e?.message ?? e).slice(0, 200);
    }
    // v22: slack_reply only serves the task's own agent or creator. A thread in a bot DM
    // (a goal created from a DM by another agent) gets the reply through the same bot DM path.
    let via = "";
    if (err && /don.t have context/i.test(err) && /^D/.test(String(g.slackChannelId ?? "")) && g.slackThreadTs) {
      let d: { err: string | null; ts: string | null; via: string };
      try { d = await dm(g, text, String(g.slackThreadTs)); } catch (e: any) { d = { err: String(e?.message ?? e).slice(0, 200), ts: null, via: "dm" }; }
      if (!d.err) { via = ` (${d.via}; slack_reply had no task context)`; err = null; ts = d.ts; }
      else err = `${err}; bot thread reply: ${d.err}`.slice(0, 300);
    }
    rec.result = err ? `refused: ${err}` : `sent${via}`;
    if (ts) rec.messageTs = ts;
    // A refused thread reply must not swallow a question for a person: fall back to the DM.
    let fb = "";
    if (err && toDm) {
      let d: { err: string | null; ts: string | null; via: string };
      try { d = await dm(g, text); } catch (e: any) { d = { err: String(e?.message ?? e).slice(0, 200), ts: null, via: "dm" }; }
      fb = d.err ? `; dm fallback refused: ${d.err}` : `; dm fallback sent (${d.via})${d.ts ? ` ts=${d.ts}` : ""}`;
      rec.result += fb;
      if (d.ts) rec.messageTs = d.ts;
    }
    try {
      await sw.app_row_patch({ appId: APP, model: "goal_event", rowId: evId, values: { reason: `${tag} ${err ? `refused: ${err}` : `sent${via}${ts ? ` ts=${ts}` : ""}`}${fb}: ${text}`.slice(0, 500) } });
    } catch { /* the claim already dedupes */ }
  }
  // Fields that clear a "what's needed" line once the goal moves on.
  function clr(g: any): any {
    return g.needsKey || g.needsYou ? { needsYou: "", needsKey: "" } : {};
  }
  // One question per new wait: the goal page shows it (needsYou) and the person gets one
  // native approval request (v19). key names the wait (hitl:<id>, cap, backoff:<kind>); the same
  // key never asks twice in a row. opts: the one-click choices (HITL waits derive them from the row).
  async function ask(g: any, key: string, q: Ask, transition: string, opts?: AskOpt[]): Promise<any> {
    if (g.needsKey === key && jsv(g.nativeAsk)?.key === key) return g;
    if (g.needsKey !== key) g = await patch(g, { needsYou: askText(g, q, false).slice(0, 4000), needsKey: key });
    return nativeAsk(g, key, q, transition, opts, 1);
  }
  // The plain v18 message, used only when the native request cannot be created, so a question is never lost.
  async function plainAsk(g: any, key: string, q: Ask, transition: string): Promise<void> {
    // A HITL id is unique; cap and backoff waits repeat over a goal's life, so their dedupe tag carries the start time.
    await notify(g, transition, `needs:${key.startsWith("hitl:") ? key : `${key}@${now.toISOString().slice(0, 16)}`}`, askText(g, q, true), true);
  }
  async function optsFor(g: any, key: string): Promise<AskOpt[]> {
    if (!key.startsWith("hitl:") || !UUID.test(key.slice(5))) return [];
    let h: any = null;
    try { h = un(await sw.app_row_get({ appId: APP, model: "hitl", rowId: key.slice(5) }))?.row; } catch { return []; }
    if (!h) return [];
    const ho = jsv(h.options);
    return hitlOpts(String(h.kind ?? ""), String(h.question ?? ""), Array.isArray(ho) ? ho.map(String) : [], g);
  }
  async function reqOf(runId: string): Promise<{ id: string; status: string; resolvedBy: string | null } | null> {
    const r = await q(`SELECT id, status, "resolvedBy" FROM approval_requests WHERE "workflowRunId" = $1 ORDER BY "createdAt" DESC LIMIT 1`, [runId]);
    return r[0] ? { id: String(r[0].id), status: String(r[0].status), resolvedBy: r[0].resolvedBy ?? null } : null;
  }
  async function askWorkflowId(): Promise<string> {
    const wf = (await q(`SELECT id, input FROM workflows WHERE name = '${ASK_WF_NAME}' LIMIT 1`))[0];
    if (!wf?.id) throw new Error(`workflow ${ASK_WF_NAME} not found`);
    // goal-ask takes its approver and Slack target from its operator-set input, never from trigger data a caller could forge.
    if (!jsv(wf.input)?.approverUserId) throw new Error(`workflow ${ASK_WF_NAME} has no input.approverUserId`);
    return String(wf.id);
  }
  // Create the request through the goal-ask workflow (its HITL node posts the Slack card).
  async function nativeAsk(g: any, key: string, q: Ask | null, transition: string, opts: AskOpt[] | undefined, tries: number, again?: any): Promise<any> {
    const rec: any = { goalId: g.id, transition, key, native: true, tries };
    notes.push(rec);
    // No person to answer a one-click request: the question goes out as a plain message.
    if (!PERSON) { rec.result = "no lane.personUserId: plain message"; if (q && !dry) await plainAsk(g, key, q, transition); return g; }
    let question = again?.question ?? null;
    if (!question) {
      const o = opts?.length ? opts : await optsFor(g, key);
      if (!o.length || !q) { rec.result = dry ? "would-ask (options come from the new HITL row)" : "no options: plain message"; if (q && !dry) await plainAsk(g, key, q, transition); return g; }
      const what = stars(sentence(plain(q.what)));
      const need = stars(sentence(plain(q.need)));
      question = {
        id: "pick", type: "single-select", required: true,
        label: clip(`${what} ${need}`, 900),
        description: [`**What happened:** ${what}`, `**What you need to decide:** ${need}`, ...(pageOf(g) ? [`[Open the goal page](${pageOf(g)})`] : []), "Pick one option. The goal applies it within 10 minutes and writes it on its timeline."].join("\n\n"),
        options: o.slice(0, 5).map((x) => ({ value: x.value, label: x.label.slice(0, 75) })),
      };
    }
    if (tries > 1) question = { ...question, label: clip(`Asking again, the first request expired unanswered. ${String(question.label).replace(/^Asking again[^.]*\.\s*/, "")}`, 900) };
    if (dry) { rec.result = `would-ask (${ASK_WF_NAME})`; rec.question = question; return g; }
    // Claim before the trigger so an overlapping tick does not open a second request.
    // shortcut: read-then-write claim (app rows have no compare-and-set); a tick racing inside this gap can still double-ask.
    const fresh = await getGoal(g.id);
    const cur = jsv(fresh?.nativeAsk);
    if (cur?.key === key && cur.tries >= tries && ["pending", "creating"].includes(cur.state)) { rec.result = "already asked"; return fresh; }
    g = await patch(g, { nativeAsk: { key, state: "creating", tries, at: now.toISOString() } });
    try {
      const askWf = await askWorkflowId();
      const r: any = un(await sw.workflow_trigger({ id: askWf, wait: false, triggerData: { goalId: g.id, title: clip(`Goal: ${titleOf(g)}`, 150), questions: [question] } }));
      const runId = r?.runId ?? r?.run?.id ?? r?.id ?? null;
      if (!runId) throw new Error("workflow_trigger returned no run: " + JSON.stringify(r).slice(0, 300));
      let req = await reqOf(runId);
      for (let i = 0; !req && i < 3; i++) { await new Promise((res) => setTimeout(res, 700)); req = await reqOf(runId); }
      const na = { key, state: "pending", tries, at: now.toISOString(), runId, requestId: req?.id ?? null, question };
      g = await patch(g, { nativeAsk: na, askLine: req ? askLineOf(req.id) : "" });
      rec.result = `asked: run ${runId}${req ? `, request ${req.id}` : ", request not created yet"}`;
      rec.requestId = req?.id ?? null;
      await event(g, "notified", { reason: `[native:${key}#${tries}] one-click request ${req ? REQ_URL(req.id) || req.id : `(run ${runId})`}${DM_USER ? " posted to the person's Slack DM" : " (no dmUserId: dashboard only)"}`.slice(0, 500), runId });
      if (g.slackTaskId && UUID.test(String(g.slackTaskId)) && req) {
        await notify(g, transition, `thread:${key}@${now.toISOString().slice(0, 16)}#${tries}`, `:raising_hand: *${slackLink(pageOf(g), titleOf(g).replace(/[<>|]/g, ""))}* needs a person. ${clip(stars(sentence(plain(q?.what ?? question.label))), 300)} One-click answer: ${REQ_URL(req.id) ? `<${REQ_URL(req.id)}|open the request> (also in their Slack DM)` : "in their Slack DM and under Approval requests on the dashboard"}.`);
      }
    } catch (e: any) {
      const err = String(e?.message ?? e).slice(0, 300);
      rec.result = `native request failed: ${err}; plain message instead`;
      g = await patch(g, { nativeAsk: { key, state: "failed", tries, at: now.toISOString(), error: err }, askLine: "" });
      await event(g, "error", { reason: `one-click request failed, sent a plain message instead: ${err}`.slice(0, 500) });
      if (q) await plainAsk(g, key, q, transition);
    }
    return g;
  }
  function askLineOf(id: string): string {
    return REQ_URL(id) ? `**Answer in one click:** [open the request](${REQ_URL(id)}). The same buttons are in your Slack DM.` : "**Answer in one click:** the request is in your Slack DM and under Approval requests on the dashboard.";
  }
  async function userName(id: string | null): Promise<string> {
    if (!id) return "someone";
    if (id === "operator") return "the shared admin key";
    try { const r = await q(`SELECT name FROM users WHERE id = $1`, [id]); if (r[0]?.name) return String(r[0].name); } catch { /* fall back to the id */ }
    return id;
  }
  // Apply one picked option. Returns the timeline text, or throws with why it could not apply.
  async function applyPick(g: any, na: any, value: string, by: string | null, late = false): Promise<string> {
    const who = await userName(by);
    const label = (na.question?.options ?? []).find((o: any) => o.value === value)?.label ?? value;
    const caller = { kind: by && /^[0-9a-f]{32}$/.test(by) ? "user" : "operator", id: by ?? "unknown", name: `${who} (one-click request)` };
    const act = async (args: any) => {
      const r: any = un(await sw.script_run({ name: "goal-actions", scope: "global", args: { caller, lane, ...args } }));
      const res = r?.result ?? r;
      if (r?.exitCode || res?.ok === false) throw new Error(String(res?.error ?? r?.stderr ?? JSON.stringify(r)).slice(0, 300));
      return res;
    };
    const [verb = "", p1, p2] = value.split(":");
    if (!late && na.key.startsWith("hitl:") && ["continue", "met", "stop"].includes(verb)) {
      await act({ op: "answer", hitlId: na.key.slice(5), decision: verb, addIterations: num(p1, 0), addBudgetUsd: num(p2, 0), answer: `${label} (picked by ${who} in the one-click request)` });
      return `"${label}" picked by ${who} in the one-click request`;
    }
    if (verb === "stop") await act({ op: "cancel", goalId: g.id });
    else if (verb === "pause") await act({ op: "pause", goalId: g.id });
    else if (verb === "cap") {
      await act({ op: "update", goalId: g.id, values: { weeklyBudgetUsd: num(p1, 0) } });
      await patch(g, { nextCheckAt: now.toISOString(), needsYou: "" });
    } else if (verb === "now") await patch(g, { nextCheckAt: now.toISOString(), needsYou: "" });
    else if (verb === "ok") await patch(g, { needsYou: "" });
    else throw new Error(`unknown option ${value}`);
    const text = `"${label}" picked by ${who} in the one-click request`;
    await event(g, "answer", { reason: text.slice(0, 500) });
    return text;
  }
  // v21: a "mark it met" pick that lands after its wait closed is not applied (the goal moved on and
  // its check still says not met), so the person gets one DM saying why instead of silence.
  async function lateNotice(g: any, na: any, value: string): Promise<void> {
    const label = (na.question?.options ?? []).find((o: any) => o.value === value)?.label ?? value;
    let why = `the goal had already moved on`;
    if (na.key.startsWith("hitl:") && UUID.test(na.key.slice(5))) {
      let h: any = null;
      try { h = un(await sw.app_row_get({ appId: APP, model: "hitl", rowId: na.key.slice(5) }))?.row; } catch { /* generic reason */ }
      const at = parseDate(h?.answeredAt);
      if (h?.status === "answered") {
        why = h.answeredBy === "goal-tick"
          ? `the goal had already gone on by itself${at ? ` at ${bcn(at)}` : ""} (${String(h.answer ?? "").replace(/^continue \(goal-tick: ([\s\S]*)\)$/, "$1")})`
          : `${h.answeredBy ?? "someone"} had already answered it${at ? ` at ${bcn(at)}` : ""} (${clip(clean(h.answer), 120)})`;
      }
    }
    const text = `:information_source: *${slackLink(pageOf(g), titleOf(g).replace(/[<>|]/g, ""))}*: your pick "${label}" came after ${why}. Nothing changed, so the goal keeps working (${g.status}). Its check last read: ${clip(stars(plain(g.lastReason ?? "no reading yet")), 220)}. It turns met by itself once the check passes. To stop it now, pause or archive it on the goal page.`;
    await notify({ ...g, slackTaskId: null }, "late-pick", `late:${na.key}#${na.tries}`, text, true);
  }
  // Every tick: read each open request. Answered -> apply and close the wait. Expired or discarded ->
  // ask again once. Still open but the wait closed another way (app answer, pause, the goal moved on) -> cancel it.
  async function sweepNative(goalId?: string): Promise<any[]> {
    const res: any[] = [];
    const list = goalId ? [await getGoal(goalId)].filter(Boolean) : await rows("goal", {});
    for (const g0 of list) {
      let g = g0;
      const na = jsv(g.nativeAsk);
      if (!na || typeof na !== "object" || !["pending", "creating"].includes(na.state)) continue;
      const r: any = { goalId: g.id, key: na.key };
      res.push(r);
      try {
        if (!na.runId) {
          // A crash between the claim and the trigger: forget the claim after 15 min so the wait asks again.
          if (now.getTime() - (parseDate(na.at)?.getTime() ?? 0) > 15 * 60000) { await patch(g, { nativeAsk: null }); r.action = "claim dropped"; }
          else r.action = "creating";
          continue;
        }
        const req = na.requestId ? (await q(`SELECT id, status, "resolvedBy" FROM approval_requests WHERE id = $1`, [na.requestId]))[0] ?? null : await reqOf(na.runId);
        if (!req) { r.action = "no request yet"; continue; }
        if (!na.requestId) { g = await patch(g, { nativeAsk: { ...na, requestId: req.id }, askLine: askLineOf(String(req.id)) }); na.requestId = String(req.id); }
        r.requestId = na.requestId;
        const closed = g.needsKey !== na.key || ["cancelled", "met"].includes(g.status);
        const done = async (state: string, why: string, extra: any = {}) => {
          await patch(g, { nativeAsk: { ...na, state, closedAt: now.toISOString(), ...extra }, askLine: "" });
          await event(g, "notified", { reason: `[native:${na.key}#${na.tries}] ${why}`.slice(0, 500), runId: na.runId });
          r.action = state;
          r.why = why;
        };
        if (req.status === "pending") {
          if (!closed) { r.action = "waiting"; continue; }
          if (dry) { r.action = "would-cancel"; continue; }
          try { if (await ownsRun(g, String(na.runId))) await sw.workflow_cancelRun({ id: na.runId, reason: "the goal's wait closed another way" }); } catch (e: any) { r.cancelError = String(e?.message ?? e).slice(0, 200); }
          await done("closed", `request ${REQ_URL(na.requestId) || na.requestId} withdrawn: the wait ended another way (goal ${g.status}${g.needsKey ? "" : ", answered or moved on"})`);
          continue;
        }
        if (dry) { r.action = `would-handle ${req.status}`; continue; }
        if (req.status === "approved") {
          const run: any = un(await sw.workflow_getRun({ id: na.runId }));
          const value = run?.run?.context?.ask?.responses?.pick ?? null;
          // The request turns approved before the workflow resumes and writes the pick: keep the ask
          // pending until the pick is readable, and give up only once the run ended without one.
          if (typeof value !== "string" && !RUN_TERMINAL.includes(run?.run?.status)) { r.action = "answer not readable yet"; continue; }
          if (closed) {
            // v21: a late stop or pause still applies (it only stops spending); a late met gets a DM saying why not.
            const verb = typeof value === "string" ? value.split(":")[0] : "";
            const stoppable = !["cancelled", "met"].includes(g.status) && !(verb === "pause" && g.status === "paused");
            if ((verb === "stop" || verb === "pause") && stoppable) {
              try {
                const text = await applyPick(g, na, value, req.resolvedBy ?? null, true);
                await done("answered", `answered after the wait already ended, still applied: ${text}`, { value, by: req.resolvedBy ?? null });
              } catch (e: any) {
                await done("failed", `late pick "${value}" could not be applied (${String(e?.message ?? e).slice(0, 250)})`, { value });
              }
              continue;
            }
            if (verb === "met" && !["met", "holding", "cancelled"].includes(g.status)) {
              await lateNotice(g, na, value);
              await done("closed", `request answered "met" after the wait already ended (goal ${g.status}); not applied, sent the person a DM saying why`, { value, by: req.resolvedBy ?? null });
              continue;
            }
            await done("closed", `request answered after the wait already ended (goal ${g.status}); nothing applied`, { value });
            continue;
          }
          if (typeof value !== "string") { await done("failed", `request answered, but its answer could not be read; answer on the goal page instead`); continue; }
          try {
            const text = await applyPick(g, na, value, req.resolvedBy ?? null);
            await done("answered", `applied: ${text}`, { value, by: req.resolvedBy ?? null });
          } catch (e: any) {
            await done("failed", `the pick "${value}" could not be applied (${String(e?.message ?? e).slice(0, 250)}); the question stays on the goal page`, { value });
          }
          continue;
        }
        // timeout, rejected or cancelled by someone else
        if (closed) { await done("closed", `request ${req.status}; the wait had already ended`); continue; }
        if (num(na.tries, 1) < ASK_MAX_TRIES) {
          await done("expired", `request ${req.status} unanswered; asking again once`);
          g = await getGoal(g.id);
          await nativeAsk(g, na.key, null, "waiting_human", undefined, num(na.tries, 1) + 1, na);
          r.action = "asked again";
        } else {
          await done("expired", `request ${req.status} unanswered twice; the question stays on the goal page`);
        }
      } catch (e: any) {
        r.action = "error";
        r.reason = String(e?.message ?? e).slice(0, 300);
      }
    }
    return res;
  }
  // q: the plain question for the person; defaults to the kind's template (askFor).
  async function hitl(g: any, kind: string, question: string, options: any[], q?: Ask) {
    const open = (await rows("hitl", { goalId: g.id, status: "open" }));
    let hid: string | null = open[0]?.id ?? null;
    const needs = open[0] && isAskObj(jsv(open[0].needs)) ? jsv(open[0].needs) : (q ?? askFor(kind, question, g));
    if (!hid) {
      if (dry) { writes.push({ goalId: g.id, hitl: kind, question, needs }); hid = "dry"; }
      else hid = un(await sw.app_row_create({ appId: APP, model: "hitl", values: { goalId: g.id, goalTitle: g.title, kind, question, options, status: "open", needs } }))?.row?.id ?? "new";
    }
    await event(g, "hitl", { reason: `${kind}: ${question}`.slice(0, 500) });
    const ng = await patch(g, { status: "waiting_human", nextCheckAt: null });
    return ask(ng, `hitl:${hid}`, needs, "waiting_human");
  }
  // Every open HITL whose goal waits on a person gets its question once, also HITLs opened
  // before v18, by goal-actions, or by hand. A HITL without a stored plain question gets the
  // kind's template; a check-script-edit HITL re-runs the check once for a current reading.
  async function sweepAsks(goalId?: string): Promise<any[]> {
    const res: any[] = [];
    for (const h of await rows("hitl", goalId ? { goalId, status: "open" } : { status: "open" })) {
      const r: any = { hitlId: h.id, goalId: h.goalId };
      res.push(r);
      try {
        // A failed read throws (r.action "error"): the question stays open for the next tick.
        const g = await getGoal(h.goalId);
        // v22: a goal cancelled (or deleted) while it waited leaves no open question behind.
        if (!g || g.status === "cancelled") {
          const values = { status: "answered", decision: "stop", answer: `closed by goal-tick: the goal is ${g ? "cancelled" : "deleted"}`, answeredBy: "goal-tick", answeredAt: now.toISOString() };
          if (dry) writes.push({ goalId: h.goalId, hitlClose: h.id, values });
          else {
            const hr = un(await sw.app_row_patch({ appId: APP, model: "hitl", rowId: h.id, values }));
            if (!hr?.row) throw new Error("hitl close failed: " + JSON.stringify(hr).slice(0, 300));
            if (g) await event(g, "answer", { reason: `hitl ${h.id} closed: goal cancelled, the question no longer applies` });
          }
          r.action = "closed";
          r.reason = `goal ${g?.status ?? "missing"}`;
          continue;
        }
        if (!g || g.status !== "waiting_human") { r.action = "skip"; r.reason = `goal ${g?.status ?? "missing"}`; continue; }
        if (g.needsKey === `hitl:${h.id}` && jsv(g.nativeAsk)?.key === `hitl:${h.id}`) { r.action = "skip"; r.reason = "already asked"; continue; }
        let qa: Ask | null = isAskObj(jsv(h.needs)) ? jsv(h.needs) : null;
        if (!qa) {
          let reading: string | undefined;
          if (h.kind === "oracle-change" && /check script changed/i.test(String(h.question ?? ""))) {
            const v = await runCheck(g);
            reading = v.verdict === "error" ? `the check could not run (${v.reason})` : `${v.verdict === "met" ? "target met" : "target not met"}: ${v.reason}`;
          }
          qa = askFor(String(h.kind ?? ""), String(h.question ?? ""), g, { reading, stops: h.kind === "exhausted" ? [...String(h.question ?? "").matchAll(/\b(iterations \d+\/\d+ used|budget \$[\d.]+\/\$[\d.]+ spent|deadline [^;?]+ passed|weekly spend \$[\d.]+\/\$[\d.]+ over 7 days)/g)].map((m) => m[1] ?? "") : undefined });
        }
        await ask(g, `hitl:${h.id}`, qa, "waiting_human");
        r.action = "asked";
      } catch (e: any) {
        r.action = "error";
        r.reason = String(e?.message ?? e).slice(0, 300);
      }
    }
    return res;
  }
  // A goal PR is ready to merge when its newest review verdict approves the current head,
  // it leaves the judge (frozen checks dir, harness workflows) untouched, the latest run of every workflow on the head finished green
  // except the goal's judge workflow (it fails until the whole goal is met), and GitHub
  // reports it mergeable.
  // shortcut: CI read from Actions runs because the script token cannot read check-runs (403); upgrade when it gets checks:read.
  async function mergeReady(p: string, g: any): Promise<{ ok: boolean; head?: string; why: string }> {
    const [repo, n] = p.split("#");
    const pr = await gh(`/repos/${repo}/pulls/${n}`);
    if (pr.state !== "open") return { ok: false, why: `${p} ${pr.state}` };
    const head = String(pr.head?.sha ?? "");
    const reviews: any[] = await ghAll(`/repos/${repo}/pulls/${n}/reviews`);
    // Gate rows are app data and review bodies are free text, so the merge decision is a person's
    // GitHub APPROVED review: a human with write access who is not the PR author. A bot "**Approve**" body never counts.
    const author = String(pr.user?.login ?? "");
    const approves = (rv: any) => rv.state === "APPROVED" && rv.user?.type === "User" && !!rv.user?.login && rv.user.login !== author && ["OWNER", "MEMBER", "COLLABORATOR"].includes(rv.author_association);
    const verdict = (rv: any) => approves(rv) ? "approve"
      : rv.state === "CHANGES_REQUESTED" || /^\s*\*\*Changes needed\*\*/i.test(rv.body ?? "") ? "changes" : null;
    const last = reviews.filter((rv) => verdict(rv)).sort((x, y) => String(x.submitted_at).localeCompare(String(y.submitted_at))).pop();
    if (!last || verdict(last) !== "approve") return { ok: false, head, why: `${p} not approved by a person other than its author` };
    if (last.commit_id !== head) return { ok: false, head, why: `${p} approved at ${String(last.commit_id).slice(0, 7)}, head ${head.slice(0, 7)}` };
    // author_association COLLABORATOR includes read and triage roles: the approver needs verified write access (maintain maps to write here).
    const perm = await gh(`/repos/${repo}/collaborators/${encodeURIComponent(last.user.login)}/permission`).catch(() => null);
    if (!["admin", "write"].includes(perm?.permission)) return { ok: false, head, why: `${p} approver ${last.user.login} has no verified write access (${perm?.permission ?? "lookup failed"})` };
    const sa = spec(g).args ?? {};
    const frozen = String(sa.frozenPath ?? "checks").replace(/\/+$/, "") + "/";
    const judgeWf = String(sa.workflowFile ?? "");
    const files: any[] = await ghAll(`/repos/${repo}/pulls/${n}/files`);
    const judgeEdit = files.map((f) => String(f.filename)).find((f) => f.startsWith(frozen) || /^\.github\/workflows\/[^/]*harness[^/]*\.ya?ml$/.test(f));
    if (judgeEdit) return { ok: false, head, why: `${p} edits the judge (${judgeEdit})` };
    const runs: any[] = await ghAll(`/repos/${repo}/actions/runs?head_sha=${head}`, "workflow_runs");
    const latest = new Map<string, any>();
    for (const w of runs) {
      if (judgeWf && String(w.path ?? "").endsWith(`/${judgeWf}`)) continue;
      const k = String(w.workflow_id ?? w.name);
      if (!latest.has(k) || String(w.created_at) > String(latest.get(k).created_at)) latest.set(k, w);
    }
    const cr = [...latest.values()];
    const pending = cr.filter((c) => c.status !== "completed").length;
    const failed = cr.filter((c) => c.status === "completed" && !["success", "neutral", "skipped"].includes(c.conclusion)).length;
    if (!cr.length || pending || failed) return { ok: false, head, why: `${p} CI ${cr.length - pending - failed}/${cr.length} workflows green, ${pending} pending, ${failed} failed` };
    if (pr.mergeable !== true || !["clean", "has_hooks", "unstable"].includes(pr.mergeable_state)) return { ok: false, head, why: `${p} mergeable=${pr.mergeable} (${pr.mergeable_state})` };
    return { ok: true, head, why: `${p} approved at ${head.slice(0, 7)}, CI ${cr.map((c) => c.name).join("+")} green, mergeable` };
  }
  // A merge gate whose open PRs are all ready gets one merge task for Lead per PR head, so an
  // approved green goal PR never waits on someone noticing the HITL. Lead merges; the next
  // tick sees the merge and answers the gate.
  async function routeMerge(h: any, g: any, prs: string[]): Promise<string> {
    const ready: any[] = [];
    for (const p of prs) {
      const m = await mergeReady(p, g);
      if (!m.ok) return `not routed: ${m.why}`;
      ready.push({ p, ...m });
    }
    const tag = `merge-route:${h.id}:${ready.map((x) => x.head.slice(0, 7)).join("+")}`;
    const dialect = await dbDialect(ctx);
    const prior = (await q(dialect === "sqlite" ? "SELECT id, status FROM agent_tasks WHERE tags LIKE ? ORDER BY createdAt DESC LIMIT 1" : `SELECT id, status FROM agent_tasks WHERE tags::text ILIKE $1 ORDER BY "createdAt" DESC LIMIT 1`, [`%"${tag}"%`]))[0];
    if (prior) return `merge task ${prior.id} (${prior.status})`;
    const lead = (await q(dialect === "sqlite" ? "SELECT id FROM agents WHERE isLead = 1 LIMIT 1" : `SELECT id FROM agents WHERE "isLead" LIMIT 1`))[0]?.id;
    if (!lead) return "not routed: no lead agent";
    const list = ready.map((x) => `- https://github.com/${x.p.split("#")[0]}/pull/${x.p.split("#")[1]} at head ${x.head}: ${x.why}`).join("\n");
    const cmds = ready.map((x) => `gh pr merge ${x.p.split("#")[1]} --repo ${x.p.split("#")[0]} --merge --match-head-commit ${x.head}`).join("\n");
    const task = `[goal:${g.id}] Merge the approved goal PR${ready.length > 1 ? "s" : ""} for "${g.title}".\n\nGate HITL ${h.id} is open: ${clip(clean(h.question), 300)}\nReady (checked by goal-tick ${now.toISOString()}):\n${list}\n\nRe-read the PR state, then merge:\n${cmds}\n\nThe next goal-tick sees the merge, answers the gate continue and dispatches the next iteration. If you decide not to merge, answer the gate HITL stop in the Goals app and say why in your output.`;
    if (dry) { writes.push({ goalId: g.id, mergeRoute: tag, agentId: lead }); return `would route to lead: ${tag}`; }
    const res: any = un(await sw.task_send({ task, agentId: lead, routingReason: "human_pinned", routingNote: "goal-tick: approved green goal PR waits on a merge gate", tags: ["goal", `goal:${g.id}`, "goal-merge", tag], followUpConfig: { disabled: true }, allowDuplicate: true, ...(spec(g).repo ? { vcsRepo: spec(g).repo } : {}) }));
    const id = res?.task?.id ?? res?.taskId ?? res?.id;
    if (!id) throw new Error("merge task_send failed: " + JSON.stringify(res).slice(0, 300));
    await event(g, "dispatch", { reason: `[merge-route] gate ${h.id}: merge task ${id} for ${ready.map((x) => x.p).join(", ")}`.slice(0, 500), taskId: id });
    return `routed merge task ${id}`;
  }
  // An open gate HITL that asks to merge PRs, all merged now, is answered continue and its goal
  // resumes: the person's call already happened on GitHub, so the goal must not wait on it.
  async function sweepGates(goalId?: string): Promise<any[]> {
    const res: any[] = [];
    const open = (await rows("hitl", goalId ? { goalId, status: "open" } : { status: "open" })).filter((h) => h.kind === "gate");
    for (const h of open) {
      const r: any = { hitlId: h.id, goalId: h.goalId };
      res.push(r);
      const skip = (reason: string) => { r.action = "skip"; r.reason = reason; };
      try {
        const qn = String(h.question ?? "");
        if (!/\bmerg/i.test(qn)) { skip("gate is not a merge"); continue; }
        const g = await getGoal(h.goalId);
        if (!g || g.status !== "waiting_human") { skip(`goal ${g?.status ?? "missing"}`); continue; }
        // Same rule as goal-actions: a parity goal becomes active only with a signed oracle.
        const ref = jsv(g.oracleRef);
        if (ref?.kind === "parity" && ref.signature?.ok !== true) { skip("parity oracle unsigned"); continue; }
        const prs = [...new Set([...qn.matchAll(PR_REF)].map((m) => `${m[1] ?? m[3] ?? spec(g).repo ?? ""}#${m[2] ?? m[4]}`))];
        if (!prs.length) { skip("gate names no PR"); continue; }
        if (prs.some((p) => !/^[\w.-]+\/[\w.-]+#\d+$/.test(p))) { skip(`no repo for ${prs.join(", ")}`); continue; }
        const merged: string[] = [];
        const open: string[] = [];
        for (const p of prs) {
          const [repo, n] = p.split("#");
          const pr = await gh(`/repos/${repo}/pulls/${n}`);
          if (pr.merged) merged.push(`${p} merged ${bcn(parseDate(pr.merged_at) ?? now)}`);
          else open.push(p);
        }
        r.prs = prs;
        if (open.length) {
          const rt = await routeMerge(h, g, open);
          skip(`not merged: ${open.join(", ")}; ${rt}`);
          continue;
        }
        const what = merged.join(", ");
        if (dry) writes.push({ goalId: g.id, hitlAnswer: h.id, decision: "continue" });
        else {
          // Re-read right before the write: a person may have answered since the list.
          const cur = un(await sw.app_row_get({ appId: APP, model: "hitl", rowId: h.id }))?.row;
          if (cur?.status !== "open") { skip(`hitl ${cur?.status ?? "missing"} meanwhile`); continue; }
          const hr = un(await sw.app_row_patch({ appId: APP, model: "hitl", rowId: h.id, values: { status: "answered", decision: "continue", answer: `continue (goal-tick: ${what})`, answeredBy: "goal-tick", answeredAt: now.toISOString() } }));
          if (!hr?.row) throw new Error("hitl patch failed: " + JSON.stringify(hr).slice(0, 300));
        }
        const ng = await patch(g, { status: "active", sameReasonStreak: 0, nextCheckAt: now.toISOString(), ...clr(g) });
        await event(ng, "answer", { reason: `gate ${h.id} auto-answered continue: ${what}`.slice(0, 500) });
        r.action = "answered";
        r.reason = what;
      } catch (e: any) {
        r.action = "error";
        r.reason = String(e?.message ?? e).slice(0, 300);
      }
    }
    return res;
  }

  // ---------------- checks ----------------
  // A goal row is app data: any app user can write checkKind and checkSpec, directly or through
  // goal-actions, and the check runs as goal-tick's agent (the lead on the seeded schedule). So the
  // row picks a check only from what the operator allowed in the workflow inputs, re-validated here
  // on every run, never at create time alone.
  const sqlChecksOn = lane.sqlChecks === true || /^(on|true)$/i.test(String(lane.sqlChecks ?? ""));
  const extraChecks = new Set((Array.isArray(lane.checkScripts) ? lane.checkScripts : String(lane.checkScripts ?? "").split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean));
  function checkAllowed(name: string): boolean {
    return /^goal-check-[\w.-]+$/.test(name) || extraChecks.has(name);
  }
  // The agent this run acts as (goal-tick's execution principal). An agent-scope check resolves
  // in this agent's scope, so pinning, version lookup and execution all use it.
  let meP: Promise<string> | null = null;
  function me(): Promise<string> {
    if (!meP) {
      meP = (async () => {
        const c: any = (ctx as any).caller;
        if (c?.agentId) return String(c.agentId);
        const r: any = await sw.agent_info({});
        const id = un(r)?.id;
        if (!id) throw new Error("goal-tick cannot read its own agent id (agent_info): " + JSON.stringify(r).slice(0, 200));
        return String(id);
      })();
      meP.catch(() => { meP = null; });
    }
    return meP;
  }
  // The agent that owns an agent-scope check: the pin's scopeId, else checkSpec.scopeId.
  function checkOwner(g: any, s: any): string | null {
    const pin = jsv(g.checkPin);
    const own = pin?.scriptName === s.scriptName && pin?.scope === "agent" ? pin.scopeId : null;
    return own ?? s.scopeId ?? null;
  }
  async function checkSql(g: any, s: any): Promise<Verdict> {
    if (!sqlChecksOn) return { verdict: "error", reason: "sql checks are off: set the goal-driver sqlChecks input to on, or give the goal a goal-check-* script" };
    const sql = String(s.sql ?? "").trim();
    if (!/^(select|with)\b/i.test(sql)) return { verdict: "error", reason: "checkSpec.sql must be one SELECT/WITH statement" };
    const op = String(s.op ?? ">=");
    const t = num(s.threshold, 1);
    const r = await q(sql.replace(/\{\{goalId\}\}/g, g.id));
    const first = r[0] ? Object.values(r[0])[0] : 0;
    const v = Number(first ?? 0);
    const ok = op === ">" ? v > t : op === "<=" ? v <= t : op === "<" ? v < t : op === "==" ? v === t : op === "!=" ? v !== t : v >= t;
    return { verdict: ok ? "met" : "not_met", reason: `value=${v} (need ${op} ${t})`, score: v };
  }
  // Why this run may not use the goal's check script, or null when it may. Execution and version
  // recording share it: a refused check records no version and leaves the pin alone.
  async function checkRefusal(g: any, s: any): Promise<string | null> {
    if (!s.scriptName) return "checkSpec.scriptName missing";
    const name = String(s.scriptName);
    if (!checkAllowed(name)) return `check script ${name} is not allowed: name it goal-check-*, or list it in the goal-driver checkScripts input`;
    if (s.scope === "agent") {
      const owner = checkOwner(g, s);
      const self = await me();
      if (owner && owner !== self) return `agent check ${name} belongs to agent ${String(owner).slice(0, 8)}, but goal-tick runs as ${self.slice(0, 8)}: make the check global or re-pin it with op rebase-oracle`;
    }
    return null;
  }
  async function checkScript(g: any, s: any): Promise<Verdict> {
    const refusal = await checkRefusal(g, s);
    if (refusal) return { verdict: "error", reason: refusal };
    const name = String(s.scriptName);
    const scope = s.scope === "agent" ? "agent" : "global";
    const r: any = un(await sw.script_run({ name, scope, args: { ...(s.args ?? {}), goal: { id: g.id, title: g.title, objective: g.objective, lastOutput: (g.lastOutput ?? "").slice(0, 4000) } } }));
    const res = r?.result;
    // `||`, not `??`: a runtime timeout returns stderr "" and the alert read "failed: " with no cause.
    if (!res || typeof res !== "object" || (r?.exitCode && r.exitCode !== 0)) return { verdict: "error", reason: `script ${s.scriptName} failed: ${String(r?.stderr || r?.error || r?.message || JSON.stringify(r)).slice(0, 300)}` };
    // A check that could not read everything returns void: true. It is a check error (retry in 10 min,
    // a backoff alert after 3), never a not_met that dispatches a worker on a partial read.
    if (res.void === true || res.verdict === "void") return { verdict: "error", reason: `check ${s.scriptName} VOID: ${String(res.reason ?? "partial read").slice(0, 460)}` };
    return { verdict: res.met ? "met" : "not_met", reason: String(res.reason ?? (res.met ? "script says met" : "script says not met")).slice(0, 500), score: typeof res.score === "number" ? res.score : null, items: Array.isArray(res.items) ? res.items : undefined };
  }
  async function gh(path: string): Promise<any> {
    const r = await fetch("https://api.github.com" + path, { headers: { Authorization: "Bearer [REDACTED:GITHUB_TOKEN]", "User-Agent": "goal-tick", Accept: "application/vnd.github+json" } });
    if (!r.ok) throw new Error(`GitHub ${r.status} on ${path}`);
    return r.json();
  }
  // Every page of a GitHub list (key: the array field of an object response). A list past 10 pages
  // throws, so a gate never decides on a partial read: the caller's error leaves the gate open.
  async function ghAll(path: string, key?: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const body = await gh(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const items = key ? body?.[key] : body;
      if (!Array.isArray(items)) throw new Error(`GitHub ${path} page ${page} returned no list`);
      out.push(...items);
      if (items.length < 100) return out;
    }
    throw new Error(`GitHub ${path} has more than 10 pages; not read in full`);
  }
  async function checkPr(g: any, s: any): Promise<Verdict> {
    const repo = String(s.repo ?? "");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { verdict: "error", reason: "checkSpec.repo must be owner/name" };
    let n = num(s.number, 0);
    if (!n) {
      const m = (g.lastOutput ?? "").match(new RegExp(`github\\.com/${repo.replace(/[.]/g, "\\.")}/pull/(\\d+)`));
      if (!m) return { verdict: "not_met", reason: "no PR opened yet" };
      n = Number(m[1]);
    }
    const pr = await gh(`/repos/${repo}/pulls/${n}`);
    if (pr.merged) return { verdict: "met", reason: `${repo}#${n} merged`, score: n };
    if ((s.require ?? "merged") === "merged") return { verdict: "not_met", reason: `${repo}#${n} ${pr.state}, not merged`, score: n };
    const head = pr.head?.sha;
    const reviews: any[] = await gh(`/repos/${repo}/pulls/${n}/reviews?per_page=100`);
    const latest: Record<string, any> = {};
    for (const rv of reviews) if (rv.state !== "COMMENTED") latest[rv.user?.login] = rv;
    const approvedAtHead = Object.values(latest).some((rv: any) => rv.state === "APPROVED" && rv.commit_id === head);
    const changes = Object.values(latest).some((rv: any) => rv.state === "CHANGES_REQUESTED");
    const runs: any = await gh(`/repos/${repo}/commits/${head}/check-runs?per_page=100`);
    const cr: any[] = runs.check_runs ?? [];
    const pending = cr.filter((c) => c.status !== "completed").length;
    const failed = cr.filter((c) => c.status === "completed" && !["success", "neutral", "skipped"].includes(c.conclusion)).length;
    const ok = approvedAtHead && !changes && pending === 0 && failed === 0 && cr.length > 0;
    return { verdict: ok ? "met" : "not_met", reason: `${repo}#${n}: approved at head=${approvedAtHead}, changes requested=${changes}, checks ${cr.length - pending - failed}/${cr.length} green, ${pending} pending, ${failed} failed`, score: n };
  }
  async function checkJev(g: any, s: any): Promise<Verdict> {
    if (!s.question) return { verdict: "error", reason: "checkSpec.question missing" };
    const t = num(s.threshold, 0.7);
    const state = `# Goal\n${g.title}\n${g.objective ?? ""}\n\n# Context\n${s.state ?? ""}\n\n# Latest work output\n${(g.lastOutput ?? "").slice(0, 6000) || "(no work output yet)"}`;
    // Via the API server: host from SYSTEM_ONE_DEFAULT_PROVIDER, key server-side.
    const r: any = await sw.systemOne_decide({ model: s.model ?? "jev-latest", state, questions: { done: { type: "noul", instructions: String(s.question) } }, timeoutMs: 20000, maxRetries: 2 });
    const j: any = r?.data ?? r;
    if (r?.success === false || j?.success === false) return { verdict: "error", reason: `Jev: ${String(j?.message ?? j?.error ?? "decision failed").slice(0, 200)}` };
    const v = Number(j?.answers?.done?.noul);
    if (isNaN(v)) return { verdict: "error", reason: "Jev returned no noul" };
    return { verdict: v >= t ? "met" : "not_met", reason: `Jev ${j.model ?? "jev"} noul=${v.toFixed(2)} (need >= ${t})`, score: v };
  }
  async function checkSubgoals(g: any): Promise<Verdict> {
    const kids = (await rows("goal", { parentGoalId: g.id })).filter((k) => k.status !== "cancelled");
    if (kids.length === 0) return { verdict: "not_met", reason: "no sub-goals" };
    const met = kids.filter((k) => k.status === "met" || k.status === "holding").length;
    return { verdict: met === kids.length ? "met" : "not_met", reason: `${met}/${kids.length} sub-goals met`, score: met / kids.length };
  }
  async function runCheck(g: any): Promise<Verdict> {
    if (dry && a.simulate?.verdict) return { verdict: a.simulate.verdict, reason: a.simulate.reason ?? `simulated ${a.simulate.verdict}`, score: null };
    const s = spec(g);
    try {
      switch (g.checkKind) {
        case "sql": return await checkSql(g, s);
        case "script": return await checkScript(g, s);
        case "pr": return await checkPr(g, s);
        case "jev": return await checkJev(g, s);
        case "subgoals": return await checkSubgoals(g);
        case "manual": return { verdict: "pending", reason: "manual check: waiting for a person" };
        default: return { verdict: "error", reason: `unknown checkKind ${g.checkKind}` };
      }
    } catch (e: any) {
      return { verdict: "error", reason: String(e?.message ?? e).slice(0, 400) };
    }
  }

  // The check script version that judged this check, e.g. "goal-check-api-p95 v2 087b531dfbb8".
  // An agent-scope check resolves in goal-tick's own agent scope (the nested script_run caller).
  async function checkVer(g: any): Promise<{ label: string; version: number; hash: string; scriptId: string } | null> {
    const s = spec(g);
    if (g.checkKind !== "script" || !s.scriptName) return null;
    // A refused check judged nothing: no version, no pin rewrite, no check-changed event.
    if (await checkRefusal(g, s)) return null;
    const scope = s.scope === "agent" ? "agent" : "global";
    const dialect = await dbDialect(ctx);
    const r = (scope === "global"
      ? await q(dialect === "sqlite" ? "SELECT id, version, contentHash FROM scripts WHERE name = ? AND scope = 'global' LIMIT 1" : `SELECT id, version, "contentHash" FROM scripts WHERE name = $1 AND scope = 'global' LIMIT 1`, [s.scriptName])
      : await q(dialect === "sqlite" ? "SELECT id, version, contentHash FROM scripts WHERE name = ? AND scope = 'agent' AND scopeId = ? LIMIT 1" : `SELECT id, version, "contentHash" FROM scripts WHERE name = $1 AND scope = 'agent' AND "scopeId" = $2 LIMIT 1`, [s.scriptName, await me()]))[0];
    if (!r?.contentHash) return null;
    return { label: `${s.scriptName} v${r.version} ${String(r.contentHash).slice(0, 12)}`, version: Number(r.version), hash: String(r.contentHash), scriptId: String(r.id) };
  }
  // The version a pinned hash had, for goals that predate checkVersion.
  async function pinnedVer(scriptId: string, name: string, hash: string): Promise<string> {
    const dialect = await dbDialect(ctx);
    const v = (await q(dialect === "sqlite" ? "SELECT MAX(version) AS v FROM script_versions WHERE scriptId = ? AND contentHash = ?" : `SELECT MAX(version) AS v FROM script_versions WHERE "scriptId" = $1 AND "contentHash" = $2`, [scriptId, hash]))[0]?.v;
    return `${name} ${v ? `v${v}` : "v?"} ${hash.slice(0, 12)}`;
  }
  function jsv(v: any): any {
    if (typeof v === "string") { try { return JSON.parse(v); } catch { return v; } }
    return v;
  }
  function hasOracle(g: any): boolean {
    const r = jsv(g.oracleRef);
    return !!(r && typeof r === "object" && r.path);
  }
  // I2: the oracle decides the verdict for rows with oracleRef. A legacy check maps to one item.
  async function evaluate(g: any, c: Verdict): Promise<Oracle | null> {
    if (!hasOracle(g) || (dry && a.simulate?.verdict)) return null;
    try {
      const r: any = un(await sw.script_run({ name: "goal-oracle", scope: "global", args: { lane, action: "evaluate", goal: { id: g.id, oracleRef: jsv(g.oracleRef), checkPin: jsv(g.checkPin), checkSpec: spec(g), checkKind: g.checkKind, parentGoalId: g.parentGoalId ?? null, coverage: g.coverage ?? null }, check: c } }));
      const res = r?.result;
      if (!res || typeof res !== "object" || (r?.exitCode && r.exitCode !== 0)) return { verdict: "error", reason: `goal-oracle failed: ${String(r?.stderr ?? r?.error ?? JSON.stringify(r)).slice(0, 300)}`, hitlKind: null, coverage: g.coverage ?? null, gaps: null };
      return res as Oracle;
    } catch (e: any) {
      return { verdict: "error", reason: `goal-oracle failed: ${String(e?.message ?? e).slice(0, 300)}`, hitlKind: null, coverage: g.coverage ?? null, gaps: null };
    }
  }
  function gapKey(v: any): string {
    const x = jsv(v);
    return Array.isArray(x) ? x.map((i: any) => `${i?.id}:${i?.state}`).sort().join(",") : "";
  }
  function openIds(g: any, o?: Oracle | null): string[] {
    const gs = o?.gaps ?? jsv(g.gaps);
    return Array.isArray(gs) ? gs.filter((x: any) => x?.state !== "deferred").map((x: any) => String(x.id)) : [];
  }
  // I4: every terminal message says what the verdict covers and what is left.
  function metText(g: any, c: Verdict, o: Oracle | null): string {
    if (!o) return `Goal met: ${titleOf(g)}. ${clip(clean(c.reason), 600)}`;
    let t = `Goal met: ${titleOf(g)}. ${o.passCount}/${o.inCount} oracle items pass.`;
    if (o.deferred?.length) t += ` Deferred: ${o.deferred.join(", ")}.`;
    if (o.parent) t += ` Parent ${clean(o.parent.title).replace(/[.\s]+$/, "")}: ${o.parent.coverage ?? "not checked"}; open: ${o.parent.open?.length ? o.parent.open.join(", ") : "none"}.`;
    return clip(t, 1500);
  }
  function stopText(g: any, c: Verdict, o: Oracle | null): string {
    const open = openIds(g, o);
    const cov = o?.coverage ?? g.coverage ?? null;
    return `Goal stopped, not met: ${titleOf(g)}. ${cov ? `${cov}. ` : ""}${open.length ? `Unmet: ${open.join(", ")}.` : `Last check: ${clip(clean(c.reason), 300)}.`}`;
  }
  async function activationOk(g: any): Promise<boolean> {
    if (claimed.has(`activation:${g.id}`)) return true;
    const tag = `[activation:ep${num(g.episode, 1)}] ok`;
    return (await rows("goal_event", { goalId: g.id, kind: "control" })).some((e) => String(e.reason ?? "").startsWith(tag));
  }

  // ---------------- work ----------------
  function brief(g: any, extra: string): string {
    const s = spec(g);
    const iter = num(g.iterations, 0) + 1;
    const fill = (t: string) => t
      .replace(/\{\{goalId\}\}/g, g.id).replace(/\{\{title\}\}/g, g.title ?? "")
      .replace(/\{\{objective\}\}/g, g.objective ?? "").replace(/\{\{lastReason\}\}/g, g.lastReason ?? "")
      .replace(/\{\{iteration\}\}/g, String(iter)).replace(/\{\{lastOutput\}\}/g, (g.lastOutput ?? "").slice(0, 1500));
    const doneWhen = g.checkKind === "sql" ? `SQL check: ${s.sql} ${s.op ?? ">="} ${s.threshold ?? 1}`
      : g.checkKind === "jev" ? `Jev judges: "${s.question}" >= ${s.threshold ?? 0.7}`
      : g.checkKind === "pr" ? `PR in ${s.repo} ${s.require === "approved_green" ? "approved at head with CI green" : "merged"}`
      : g.checkKind === "script" ? `script ${s.scriptName} returns met`
      : g.checkKind;
    return [
      `[goal:${g.id}] ${g.title}`,
      `Objective: ${g.objective ?? g.title}`,
      `Done when (checked independently by the goal driver, not by you): ${doneWhen}`,
      `${isForever(g) ? `Iteration ${iter} (standing goal, ${cadence(g)})` : `Iteration ${iter}/${num(g.maxIterations, 3)}`}${num(g.episode, 1) > 1 ? ` of episode ${num(g.episode, 1)} (the goal was met, held, then missed again)` : ""}. Last check: ${g.lastReason ?? "none yet"}`,
      g.briefTemplate ? fill(String(g.briefTemplate)) : "",
      extra,
      rulesLine(g),
    ].filter(Boolean).join("\n\n");
  }
  async function send(g: any, task: string, dependsOn?: string[]): Promise<string> {
    const s = spec(g);
    const req: any = {
      task,
      // goal-rpi marks a phase task: processGoal resumes a cut dispatch only from one of these.
      tags: ["goal", `goal:${g.id}`, ...(g.workMode === "rpi" ? ["goal-rpi"] : [])],
      taskType: "goal-iteration",
      followUpConfig: { disabled: true },
      allowDuplicate: true,
      modelTier: g.modelTier ?? "regular",
    };
    const rt = jsv(g.routing) ?? {};
    const avoid: string[] = Array.isArray(rt.avoidAgentIds) ? rt.avoidAgentIds : [];
    const fallback: string[] = Array.isArray(rt.fallback) ? rt.fallback : [];
    const pick = g.ownerAgentId && !avoid.includes(g.ownerAgentId) ? g.ownerAgentId : fallback.find((x) => !avoid.includes(x)) ?? null;
    if (pick) {
      req.agentId = pick;
      req.routingReason = "human_pinned";
      req.routingNote = pick === g.ownerAgentId ? "Goal owner pinned on the goal row; dispatched by goal-tick" : `Rerouted by goal-tick: fallback after ${avoid.map((x) => x.slice(0, 8)).join(", ")} refused or failed`;
    } else if (avoid.length) {
      req.routingNote = `Rerouted by goal-tick to the pool: avoid ${avoid.map((x) => x.slice(0, 8)).join(", ")}`;
    }
    if (dependsOn?.length) req.dependsOn = dependsOn;
    if (s.repo && /^[\w.-]+\/[\w.-]+$/.test(s.repo)) req.vcsRepo = s.repo;
    const r: any = un(await sw.task_send(req));
    const id = r?.task?.id ?? r?.taskId ?? r?.id;
    if (!id) throw new Error("task_send failed: " + JSON.stringify(r).slice(0, 300));
    return id;
  }
  async function dispatch(g: any): Promise<{ taskIds: string[]; runId: string | null }> {
    if (dry) { writes.push({ goalId: g.id, dispatch: g.workMode }); return { taskIds: [], runId: null }; }
    if (g.workMode === "task") return { taskIds: [await send(g, brief(g, ""))], runId: null };
    if (g.workMode === "rpi") return { taskIds: await rpi(g, []), runId: null };
    if (g.workMode === "workflow") {
      if (!g.workflowId) throw new Error("workMode workflow needs workflowId");
      const r: any = un(await sw.workflow_trigger({ id: g.workflowId, wait: false, triggerData: { goalId: g.id, title: g.title, objective: g.objective, lastReason: g.lastReason ?? "", iteration: num(g.iterations, 0) + 1, brief: brief(g, ""), avoidAgentIds: jsv(g.routing)?.avoidAgentIds ?? [] } }));
      const runId = r?.runId ?? r?.run?.id;
      if (!runId) throw new Error("workflow_trigger failed: " + JSON.stringify(r).slice(0, 300));
      return { taskIds: [], runId };
    }
    return { taskIds: [], runId: null };
  }
  // The three rpi phases after the ones already sent (have). Each sent id is saved on the row before
  // the next send, so a failed send leaves a partial inflightTaskIds that the next tick resumes.
  async function rpi(g: any, have: string[]): Promise<string[]> {
    const ids = [...have];
    const phases = [
      () => "Use the `researching` skill.\n\n" + brief(g, "Phase 1/3 research: find out what the next step toward the objective needs. Put findings (or an agent-fs doc link) in your output."),
      () => "Use the `planning` skill.\n\n" + brief(g, `Phase 2/3 planning: read the research output (get-task-details ${ids[0]}) and write a concrete plan for ONE PR.`),
      () => "Use the `implementing` skill.\n\n" + brief(g, `Phase 3/3 implementing: implement the plan from task ${ids[1]} (get-task-details). Open one PR, do not merge. Put the PR URL in your output.`),
    ];
    for (let i = ids.length; i < phases.length; i++) {
      ids.push(await send(g, phases[i]!(), i ? [ids[i - 1]!] : undefined));
      if (i < phases.length - 1) await patch(g, { inflightTaskIds: [...ids] });
    }
    return ids;
  }
  // A graceful-shutdown resume marks a task superseded and continues it as a child
  // (parentTaskId = old id, created after the supersede). Follow that chain to the
  // newest successor. Returns null when the task is not superseded or has none, so a
  // superseded task without a successor still settles as failed.
  async function successor(id: string): Promise<string | null> {
    const dialect = await dbDialect(ctx);
    let cur: any = (await q(dialect === "sqlite" ? "SELECT id, status, finishedAt FROM agent_tasks WHERE id = ?" : `SELECT id, status, ${PG_ISO('"finishedAt"', "finishedAt")} FROM agent_tasks WHERE id = $1`, [id]))[0];
    let moved = false;
    for (let i = 0; cur && cur.status === "superseded" && i < 10; i++) {
      const k = (await q(dialect === "sqlite" ? "SELECT id, status, finishedAt FROM agent_tasks WHERE parentTaskId = ? AND status != 'cancelled' AND createdAt >= ? ORDER BY (tags LIKE '%\"auto-resume\"%') DESC, createdAt DESC LIMIT 1" : `SELECT id, status, ${PG_ISO('"finishedAt"', "finishedAt")} FROM agent_tasks WHERE "parentTaskId" = $1 AND status != 'cancelled' AND "createdAt" >= COALESCE(NULLIF($2::text, '')::timestamptz, '-infinity'::timestamptz) ORDER BY (tags::text ILIKE '%"auto-resume"%') DESC NULLS LAST, "createdAt" DESC LIMIT 1`, [cur.id, cur.finishedAt ?? ""]))[0];
      if (!k) break;
      cur = k;
      moved = true;
    }
    return moved && cur ? String(cur.id) : null;
  }
  // The task plus every superseded ancestor it resumed, so cost covers the whole chain.
  async function chainOf(id: string): Promise<string[]> {
    const chain = [id];
    const dialect = await dbDialect(ctx);
    for (let i = 0; i < 10; i++) {
      const c = (await q(dialect === "sqlite" ? "SELECT p.id AS pid FROM agent_tasks t JOIN agent_tasks p ON p.id = t.parentTaskId WHERE t.id = ? AND p.status = 'superseded' AND t.createdAt >= COALESCE(p.finishedAt, '')" : `SELECT p.id AS pid FROM agent_tasks t JOIN agent_tasks p ON p.id = t."parentTaskId" WHERE t.id = $1 AND p.status = 'superseded' AND (p."finishedAt" IS NULL OR t."createdAt" >= p."finishedAt")`, [chain[chain.length - 1]]))[0];
      if (!c?.pid || chain.includes(String(c.pid))) break;
      chain.push(String(c.pid));
    }
    return chain;
  }
  // Any app user can write the goal row, and this script reads and cancels as its agent. So an id on
  // the row counts only when this goal started that work: a task by its goal tag (a resume child has
  // none, so its superseded ancestors count), a workflow run by the goal id in its trigger data.
  async function workTags(id: string): Promise<string[]> {
    const tags: string[] = [];
    for (const t of await chainOf(id)) tags.push(...(jsv((await q("SELECT tags FROM agent_tasks WHERE id = $1", [t]))[0]?.tags) ?? []));
    return tags;
  }
  async function ownsRun(g: any, runId: string): Promise<boolean> {
    const r = (await q(`SELECT "triggerData" FROM workflow_runs WHERE id = $1`, [runId]))[0];
    return jsv(r?.triggerData)?.goalId === g.id;
  }
  // v21: defer-task completes a task with statusKind "deferred"; a one-time schedule later wakes a child
  // (parentTaskId = that task) that carries the work on. The work ends only when that chain ends.
  // Tags are no signal: wake-up children keep the "deferred" tag even when they finish for real.
  // open names what is still running or due; null means the chain ended at leaf.
  async function deferTail(id: string): Promise<{ leaf: string; chain: string[]; open: string | null }> {
    const chain: string[] = [];
    // shortcut: postgres only; sqlite keeps the v20 settle (a deferred task counts as done), upgrade if sqlite runs goals again.
    if ((await dbDialect(ctx)) !== "postgres") return { leaf: id, chain, open: null };
    const cut = dryRun && a.asOf ? parseDate(a.asOf) : null;
    const cutS = cut ? cut.toISOString() : "";
    let cur = id;
    for (let i = 0; i < 20; i++) {
      const t = (await q(`SELECT id, status, "statusKind", ${PG_ISO('"finishedAt"', "finishedAt")} FROM agent_tasks WHERE id = $1`, [cur]))[0];
      if (!t) break;
      const fin = parseDate(t.finishedAt);
      const ended = cut ? !!fin && fin <= cut : TERMINAL.includes(t.status);
      if (!ended) return { leaf: cur, chain, open: chain.length ? `deferred work ${cur.slice(0, 8)} still running` : null };
      if (t.status !== "completed" || t.statusKind !== "deferred") break;
      const k = (await q(`SELECT id FROM agent_tasks WHERE "parentTaskId" = $1 AND "createdAt" >= $2::timestamptz AND "createdAt" <= COALESCE(NULLIF($3::text, '')::timestamptz, 'infinity'::timestamptz) ORDER BY (tags::text ILIKE '%"scheduled"%') DESC, "createdAt" ASC LIMIT 1`, [cur, t.finishedAt, cutS]))[0];
      if (!k) {
        const due = (await q(`SELECT id FROM scheduled_tasks WHERE "parentTaskId" = $1 AND ${cut ? `"createdAt" <= $2::timestamptz AND ("lastRunAt" IS NULL OR "lastRunAt" > $2::timestamptz)` : "enabled AND $2::text = ''"} LIMIT 1`, [cur, cutS]))[0];
        return { leaf: cur, chain, open: due ? `${cur.slice(0, 8)} deferred, wake-up scheduled` : null };
      }
      cur = (await successor(String(k.id))) ?? String(k.id);
      chain.push(cur);
    }
    return { leaf: cur, chain, open: null };
  }
  async function settlement(g: any): Promise<any> {
    if (dry && typeof a.simulate?.output === "string") {
      // A simulated output is a failed step when simulate.failure says so or the classifier finds a refusal/infra text.
      const cls = a.simulate.failure ?? classify(a.simulate.output);
      const fails = a.simulate.failure || cls !== "product" ? [{ taskId: arr(g.inflightTaskIds)[0] ?? null, agentId: g.ownerAgentId ?? null, reason: a.simulate.output, cls }] : [];
      return { settled: true, settledAt: now, costUsd: 0, output: a.simulate.output, summary: "simulated settlement", ids: [], failures: fails };
    }
    const ids = arr(g.inflightTaskIds);
    if (g.inflightRunId && UUID.test(g.inflightRunId)) {
      const dialect = await dbDialect(ctx);
      const run = (await q(dialect === "sqlite" ? "SELECT status, finishedAt, error FROM workflow_runs WHERE id = ?" : `SELECT status, ${PG_ISO('"finishedAt"', "finishedAt")}, error FROM workflow_runs WHERE id = $1`, [g.inflightRunId]))[0];
      if (!run) return { settled: true, settledAt: now, costUsd: 0, output: "workflow run not found", ids: [] };
      if (!RUN_TERMINAL.includes(run.status)) return { settled: false };
      const pgRunCost = `SELECT COALESCE(SUM(c."totalCostUsd"),0)::float8 AS usd FROM session_costs c JOIN agent_tasks t ON t.id = c."taskId" WHERE t."workflowRunId" = $1`;
      const pgRunLast = `SELECT output FROM agent_tasks WHERE "workflowRunId" = $1 AND status = 'completed' ORDER BY "finishedAt" DESC NULLS LAST LIMIT 1`;
      const pgRunFailed = `SELECT id, "agentId", status, "failureReason" FROM agent_tasks WHERE "workflowRunId" = $1 AND status IN ('failed','cancelled','superseded') ORDER BY "finishedAt" DESC NULLS LAST LIMIT 20`;
      const cost = (await q(dialect === "sqlite" ? "SELECT COALESCE(SUM(c.totalCostUsd),0) AS usd FROM session_costs c JOIN agent_tasks t ON t.id = c.taskId WHERE t.workflowRunId = ?" : pgRunCost, [g.inflightRunId]))[0]?.usd ?? 0;
      const last = (await q(dialect === "sqlite" ? "SELECT output FROM agent_tasks WHERE workflowRunId = ? AND status = 'completed' ORDER BY finishedAt DESC LIMIT 1" : pgRunLast, [g.inflightRunId]))[0];
      const ft = run.status === "completed" ? [] : await q(dialect === "sqlite" ? "SELECT id, agentId, status, failureReason FROM agent_tasks WHERE workflowRunId = ? AND status IN ('failed','cancelled','superseded') ORDER BY finishedAt DESC LIMIT 20" : pgRunFailed, [g.inflightRunId]);
      const failures = ft.map((t) => ({ taskId: t.id, agentId: t.agentId ?? null, reason: String(t.failureReason ?? t.status), cls: classify(`${t.status === "superseded" ? "superseded " : ""}${t.failureReason ?? ""}`) }));
      if (run.status !== "completed" && failures.length === 0 && run.error) failures.push({ taskId: null, agentId: null, reason: String(run.error), cls: classify(String(run.error)) });
      const agents = (await q(dialect === "sqlite" ? "SELECT DISTINCT agentId FROM agent_tasks WHERE workflowRunId = ? AND agentId IS NOT NULL LIMIT 20" : `SELECT DISTINCT "agentId" FROM agent_tasks WHERE "workflowRunId" = $1 AND "agentId" IS NOT NULL LIMIT 20`, [g.inflightRunId])).map((r) => r.agentId);
      return { settled: true, settledAt: parseDate(run.finishedAt) ?? now, costUsd: Number(cost), output: last?.output ?? run.error ?? "", summary: `workflow run ${run.status}`, runId: g.inflightRunId, ids: [], failures, agents };
    }
    if (ids.length === 0) return { settled: true, settledAt: now, costUsd: 0, output: "", ids };
    const resumed: Record<string, string> = {};
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const nx = await successor(id);
      if (nx) { resumed[id] = nx; ids[i] = nx; }
    }
    if (Object.keys(resumed).length && !dryRun) {
      g = await patch(g, { inflightTaskIds: ids });
      await event(g, "resume", { reason: `superseded task resumed, now waiting on: ${Object.entries(resumed).map(([o, n]) => `${o.slice(0, 8)} -> ${n.slice(0, 8)}`).join(", ")}`.slice(0, 500), taskId: ids[ids.length - 1] });
    }
    // v21: a deferred task stays in flight until its wake-up chain ends; status and output come from the chain's last task.
    const tails: Record<string, { leaf: string; chain: string[] }> = {};
    for (const i of ids) {
      const d = await deferTail(i);
      if (d.open) return { settled: false, ids, resumed, waitingOn: d.open };
      if (d.chain.length) tails[i] = d;
    }
    const lids = ids.map((i) => tails[i]?.leaf ?? i);
    const ph = lids.map(() => "?").join(",");
    const dialect = await dbDialect(ctx);
    const pgPh = lids.map((_, i) => `$${i + 1}`).join(",");
    const ts = await q(dialect === "sqlite" ? `SELECT id, agentId, status, finishedAt, output, failureReason FROM agent_tasks WHERE id IN (${ph})` : `SELECT id, "agentId", status, ${PG_ISO('"finishedAt"', "finishedAt")}, output, "failureReason" FROM agent_tasks WHERE id IN (${pgPh})`, lids);
    const byId: Record<string, any> = Object.fromEntries(ts.map((t) => [t.id, t]));
    const last = byId[lids[lids.length - 1]!];
    const bad = ts.find((t) => BAD.includes(t.status));
    const settled = (last && TERMINAL.includes(last.status)) || !!bad;
    if (!settled) return { settled: false, ids, resumed };
    if (bad && !dryRun) {
      for (const t of ts) if (!TERMINAL.includes(t.status)) { try { await sw.task_cancel({ taskId: t.id, reason: "goal chain step failed" }); } catch { /* best effort */ } }
    }
    const fin = ts.map((t) => parseDate(t.finishedAt)).filter(Boolean) as Date[];
    const settledAt = fin.length ? new Date(Math.max(...fin.map((d) => d.getTime()))) : now;
    const chain: string[] = [];
    for (const i of ids) for (const x of [i, ...(tails[i]?.chain ?? [])]) for (const c of await chainOf(x)) if (!chain.includes(c)) chain.push(c);
    const cost = (await q(dialect === "sqlite" ? `SELECT COALESCE(SUM(totalCostUsd),0) AS usd FROM session_costs WHERE taskId IN (${chain.map(() => "?").join(",")})` : `SELECT COALESCE(SUM("totalCostUsd"),0)::float8 AS usd FROM session_costs WHERE "taskId" IN (${chain.map((_, i) => `$${i + 1}`).join(",")})`, chain))[0]?.usd ?? 0;
    const output = bad ? `FAILED (${bad.status}): ${bad.failureReason ?? ""}` : (last?.output ?? "");
    const failures = ts.filter((t) => BAD.includes(t.status)).map((t) => ({ taskId: t.id, agentId: t.agentId ?? null, reason: String(t.failureReason ?? t.status), cls: classify(`${t.status === "superseded" ? "superseded " : ""}${t.failureReason ?? ""}`) }));
    const agents = ts.map((t) => t.agentId).filter(Boolean);
    return { settled: true, settledAt, costUsd: Number(cost), output: String(output), summary: ids.map((i, n) => `${i.slice(0, 8)}=${tails[i] ? `deferred -> ${lids[n]!.slice(0, 8)}=` : ""}${byId[lids[n]!]?.status ?? "?"}`).join(", "), ids, chain, resumed, failures, agents, deferred: Object.fromEntries(Object.entries(tails).map(([k, v]) => [k, v.chain])) };
  }

  // ---------------- holding ----------------
  function dates(v: any): Date[] {
    let x = v;
    if (typeof x === "string") { try { x = JSON.parse(x); } catch { x = []; } }
    return (Array.isArray(x) ? x : []).map(parseDate).filter(Boolean) as Date[];
  }
  // Spend over the last 7 days, across episodes, from settled events.
  async function weekEvents(g: any): Promise<{ at: number; usd: number }[]> {
    const since = now.getTime() - 7 * 86400000;
    const ev = await rows("goal_event", { goalId: g.id, kind: "settled" });
    return ev.map((e) => ({ at: parseDate(e.createdAt)?.getTime() ?? 0, usd: num(e.costUsd, 0) }))
      .filter((e) => e.at >= since).sort((x, y) => x.at - y.at);
  }
  async function weekSpend(g: any): Promise<number> {
    return (await weekEvents(g)).reduce((s, e) => s + e.usd, 0);
  }
  // When the 7-day spend falls back under the cap, as settled events age out of the window.
  async function capReleaseAt(g: any, cap: number): Promise<Date> {
    const ev = await weekEvents(g);
    let left = ev.reduce((s, e) => s + e.usd, 0);
    for (const e of ev) {
      left -= e.usd;
      if (left < cap) return new Date(Math.max(e.at + 7 * 86400000 + 60000, now.getTime() + 10 * 60000));
    }
    return new Date(now.getTime() + 10 * 60000);
  }
  function weeklyCap(g: any): number {
    const w = num(g.weeklyBudgetUsd, 0);
    if (w > 0) return w;
    // A forever goal always has a weekly cap: it has no other cost limit.
    return num(g.holdMinutes, 0) > 0 || isForever(g) ? num(g.budgetUsd, 5) : 0;
  }
  // Forever goals: a stuck/unstable/error streak writes an event and waits one cooldown
  // period (min 60) instead of opening a HITL. The streak resets so the next period runs.
  async function backoff(g: any, kind: string, reason: string, status: string): Promise<any> {
    const wait = Math.max(num(g.cooldownMinutes, 0), 60);
    const next = new Date(now.getTime() + wait * 60000);
    g = await patch(g, { status, nextCheckAt: next.toISOString(), sameReasonStreak: 0 });
    await event(g, "backoff", { reason: `${kind} (forever goal, no HITL): ${reason}. Next check ${bcn(next)}`.slice(0, 500) });
    const why = kind === "stuck" ? `Workers made no progress: the last checks all gave the same result (${plain(g.lastReason)})`
      : kind === "error" ? `Its check failed 3 times in a row (${plain(reason.replace(/^(holding )?check failed 3 times running:\s*/i, ""))})`
      : kind === "unstable" ? `It reached its target, then slipped back again several times in 7 days. Latest reading: ${plain(g.lastReason)}`
      : `Workers found nothing they are allowed to do for a long time (${plain(reason)})`;
    await ask(g, `backoff:${kind}`, {
      what: `${sentence(why)} It paused itself and tries again on ${bcn(next)}`,
      need: `Nothing, if that is fine: it retries by itself on ${bcn(next)}`,
      options: [`Do nothing: it retries on ${bcn(next)}`, "Pause it: the Pause button on the goal page", "Archive it: the Cancel button on the goal page"],
      how: HOW_WAIT,
    }, "backoff", backoffOpts(bcn(next)));
    return { id: g.id, action: "backoff", reason: kind, until: next.toISOString() };
  }
  async function hold(g: any, reason: string, entering: boolean, text?: string): Promise<any> {
    const hm = num(g.holdMinutes, 0);
    const next = new Date(now.getTime() + hm * 60000);
    const v: any = { status: "holding", nextCheckAt: next.toISOString(), ...clr(g) };
    if (entering) v.heldSince = now.toISOString();
    if (num(g.holdMisses, 0) > 0) v.holdMisses = 0;
    g = await patch(g, v);
    if (entering) {
      await event(g, "hold", { reason: `met, holding: ${reason}. Re-check every ${hm} min, next ${bcn(next)}`.slice(0, 500) });
      await notify(g, "met", `met:ep${num(g.episode, 1)}`, text ?? `Goal met: ${titleOf(g)}. ${clip(clean(reason), 600)}`);
    }
    return g;
  }

  // ---------------- one goal ----------------
  async function processGoal(g: any, force: boolean): Promise<any> {
    let live = g.status === "active" || g.status === "cooldown";
    const holding = g.status === "holding";
    if (!live && !holding && !force) return { id: g.id, action: "skip", reason: g.status };
    const forever = isForever(g);
    // iterCap is the app's display cap (N/5 or N/∞); keep it in sync with forever/maxIterations.
    if (g.iterCap !== capLabel(g)) g = await patch(g, { iterCap: capLabel(g) });

    let have = arr(g.inflightTaskIds);
    let cutRpi = false;
    // simulate is an operator preview: it settles the ids it was given.
    if (!a.simulate && (have.length || g.inflightRunId)) {
      const tags = new Map<string, string[]>();
      for (const id of have) tags.set(id, await workTags(id));
      const own = have.filter((id) => tags.get(id)!.includes(`goal:${g.id}`));
      const foreign = have.filter((id) => !own.includes(id));
      const foreignRun = g.inflightRunId && !(await ownsRun(g, String(g.inflightRunId))) ? String(g.inflightRunId) : "";
      if (foreign.length || foreignRun) {
        g = await patch(g, { inflightTaskIds: own, ...(foreignRun ? { inflightRunId: "" } : {}) });
        await event(g, "error", { reason: `dropped work this goal did not start: ${[...foreign, foreignRun].filter(Boolean).join(", ")}`.slice(0, 500) });
        have = own;
      }
      cutRpi = have.length > 0 && tags.get(have[0]!)!.includes("goal-rpi");
    }

    // An rpi dispatch cut between phases (a failed send) left 1-2 saved ids and no counted iteration:
    // send only the missing phases and count the iteration now, so research never runs twice.
    // A task from another work mode is a whole, counted dispatch: a switch to rpi settles it first.
    if (cutRpi && g.workMode === "rpi" && !g.inflightRunId && have.length < 3) {
      if (dry) { writes.push({ goalId: g.id, dispatch: "rpi", resume: have }); return { id: g.id, action: "dispatch", resumed: have }; }
      const ids = await rpi(g, have);
      g = await patch(g, { iterations: num(g.iterations, 0) + 1, inflightTaskIds: ids, inflightRunId: "", status: "active", nextCheckAt: null, ...clr(g) });
      await event(g, "dispatch", { reason: `rpi iteration ${g.iterations}/${capLabel(g)} resumed at phase ${have.length + 1}/3: ${ids.join(", ")}`.slice(0, 500), taskId: ids[ids.length - 1] ?? null, runId: null });
      return { id: g.id, action: "dispatch", resumed: have, taskIds: ids, runId: null };
    }
    if (have.length || g.inflightRunId) {
      const s = await settlement(g);
      if (!s.settled) return { id: g.id, action: "skip", reason: "work in flight" };
      const spent = Math.round((num(g.spentUsd, 0) + s.costUsd) * 10000) / 10000;
      const total = Math.round((num(g.totalSpentUsd, num(g.spentUsd, 0)) + s.costUsd) * 10000) / 10000;
      g = await patch(g, { inflightTaskIds: [], inflightRunId: "", spentUsd: spent, totalSpentUsd: total, lastOutput: String(s.output ?? "").slice(0, 8000) });
      await event(g, "settled", { reason: (s.summary ?? "").slice(0, 500), taskId: s.ids?.[s.ids.length - 1] ?? null, runId: s.runId ?? null, costUsd: Math.round(s.costUsd * 10000) / 10000 });
      // I5: a refusal or infra failure reroutes and refunds the iteration (no HITL) while the
      // budget lasts; the third one in an episode falls through as product.
      const rr = (s.failures ?? []).filter((f: any) => f.cls === "refusal" || f.cls === "infra");
      const rt0 = jsv(g.routing) ?? {};
      if (s.agents?.length) rt0.lastAgentIds = [...new Set(s.agents as string[])];
      if (rr.length && rr.length === (s.failures ?? []).length && num(g.refunds, 0) < MAX_REFUNDS && num(g.spentUsd, 0) < num(g.budgetUsd, 5) && !(parseDate(g.deadline) && now > parseDate(g.deadline)!)) {
        const avoid = [...new Set([...(Array.isArray(rt0.avoidAgentIds) ? rt0.avoidAgentIds : []), ...rr.map((f: any) => f.agentId).filter(Boolean)])];
        g = await patch(g, { iterations: Math.max(0, num(g.iterations, 0) - 1), refunds: num(g.refunds, 0) + 1, routing: { ...rt0, avoidAgentIds: avoid }, waitState: null });
        await event(g, "reroute", { reason: `${rr[0].cls}: ${clip(clean(rr[0].reason), 300)}. Iteration refunded (${g.iterations}/${capLabel(g)}, refund ${g.refunds}/${MAX_REFUNDS}); avoid ${avoid.map((x: string) => x.slice(0, 8)).join(", ") || "none"}`.slice(0, 500), taskId: rr[0].taskId ?? null, runId: s.runId ?? null });
        const d = await dispatch(g);
        g = await patch(g, { iterations: num(g.iterations, 0) + 1, inflightTaskIds: d.taskIds, inflightRunId: d.runId ?? "", status: "active", nextCheckAt: null, ...clr(g) });
        await event(g, "dispatch", { reason: `reroute ${g.workMode} iteration ${g.iterations}/${capLabel(g)}: ${d.taskIds.join(", ") || d.runId || "(dry)"}`.slice(0, 500), taskId: d.taskIds[d.taskIds.length - 1] ?? null, runId: d.runId });
        return { id: g.id, action: "reroute", failure: rr[0].cls, avoidAgentIds: avoid, refunds: g.refunds, taskIds: d.taskIds, runId: d.runId };
      }
      if (s.agents?.length) g = await patch(g, { routing: rt0 });
      const gate = String(s.output ?? "").match(/^\s*GATED:\s*(.+)$/m);
      if (gate) {
        await hitl(g, "gate", `Gated step needs approval: ${(gate[1] ?? "").slice(0, 400)}`, ["continue", "stop", "met"]);
        return { id: g.id, action: "hitl", reason: "gate" };
      }
      // Wait: the iteration took no action because an approved dependency is busy.
      // It spends a cooldown, not an iteration, and opens no HITL until the waits
      // have lasted MAX_WAIT_MIN.
      const w = waitLine(s.output);
      if (w) {
        const ws = waitOf(g);
        const since = parseDate(ws?.since) ?? s.settledAt;
        const waits = num(ws?.count, 0) + 1;
        g = await patch(g, { iterations: Math.max(0, num(g.iterations, 0) - 1), waitState: { since: since.toISOString(), count: waits, last: w } });
        await event(g, "wait", { reason: `wait ${waits} since ${bcn(since)}, iteration refunded (${g.iterations}/${capLabel(g)}): ${w}`.slice(0, 500), taskId: s.ids?.[s.ids.length - 1] ?? null, runId: s.runId ?? null });
        const waitedMin = (now.getTime() - since.getTime()) / 60000;
        if (waitedMin >= MAX_WAIT_MIN) {
          g = await patch(g, { waitState: null });
          const what = `Waited ${Math.round(waitedMin / 60)} h (${waits} iterations since ${bcn(since)}) with no allowed action. Last: ${w}`;
          // I5: a long wait is neither budget nor policy, so it backs off instead of asking.
          return backoff(g, "wait", what, "cooldown");
        }
      } else if (waitOf(g)) {
        g = await patch(g, { waitState: null });
      }
      const cd = num(g.cooldownMinutes, 0);
      if (cd > 0 && live) {
        const next = new Date(s.settledAt.getTime() + cd * 60000);
        g = await patch(g, { status: "cooldown", nextCheckAt: next.toISOString() });
        await event(g, "cooldown", { reason: `cooldown ${cd} min, next check ${bcn(next)}` });
        if (next > now && !force) return { id: g.id, action: "cooldown", until: next.toISOString() };
      }
    }

    const due = parseDate(g.nextCheckAt);
    if ((live || holding) && !force && due && due > now) return { id: g.id, action: "skip", reason: "not due" };
    if (g.checkKind === "manual" && g.status === "waiting_human") return { id: g.id, action: "skip", reason: "waiting for a person" };

    const raw = await runCheck(g);
    const o = await evaluate(g, raw);
    const c: Verdict = o ? { verdict: o.verdict, reason: o.reason, score: raw.score ?? null } : raw;
    // CI on the judged head has not finished (a fresh merge): every item is unverified and
    // nothing failed. Wait for the next tick: no dispatch, no 0/N gaps, no streak.
    if (c.verdict === "not_met" && !o?.hitlKind && !o?.unmet?.length && !raw.items?.length && CI_PENDING.test(raw.reason)) {
      // shortcut: the wait start is read from goal_event rows (list cap 1000); a goal past the cap may stop waiting early.
      const at = (e: any) => parseDate(e.createdAt)?.getTime() ?? 0;
      const lastCheck = Math.max(0, ...(await rows("goal_event", { goalId: g.id, kind: "check" })).map(at));
      const since = Math.min(now.getTime(), ...(await rows("goal_event", { goalId: g.id, kind: "wait" })).filter((e) => String(e.reason ?? "").startsWith("[ci-pending]") && at(e) > lastCheck).map(at));
      const waited = Math.round((now.getTime() - since) / 60000);
      if (waited < MAX_CI_WAIT_MIN) {
        g = await patch(g, { lastCheckedAt: now.toISOString(), nextCheckAt: null });
        await event(g, "wait", { reason: `[ci-pending] ${raw.reason}; no iteration dispatched, waited ${waited}/${MAX_CI_WAIT_MIN} min, next tick re-checks`.slice(0, 500) });
        return { id: g.id, action: "wait", reason: "ci-pending", judge: raw.reason, waitedMin: waited };
      }
    }
    const streak = c.reason === g.lastReason ? num(g.sameReasonStreak, 0) + 1 : 1;
    const cv: any = { lastVerdict: c.verdict, lastReason: c.reason, lastScore: c.score ?? null, lastCheckedAt: now.toISOString(), sameReasonStreak: streak };
    const gapsChanged = !!o?.gaps && gapKey(o.gaps) !== gapKey(g.gaps);
    if (o?.gaps) { cv.gaps = o.gaps; cv.coverage = o.coverage; }
    // v18: the check script version is recorded on every check; an edit writes one timeline
    // event instead of freezing the goal (the judge pin is gone).
    const ver = await checkVer(g).catch(() => null);
    let verChange: string | null = null;
    if (ver) {
      const pin = jsv(g.checkPin);
      const prev = typeof g.checkVersion === "string" && g.checkVersion ? g.checkVersion
        : pin?.contentHash && pin.scriptName === spec(g).scriptName ? await pinnedVer(ver.scriptId, String(pin.scriptName), String(pin.contentHash)) : "";
      if (prev && prev.split(" ").pop() !== ver.hash.slice(0, 12)) verChange = `check changed ${prev.split(" ")[1] ?? "?"} -> v${ver.version} (${spec(g).scriptName}: ${prev.split(" ").pop()} -> ${ver.hash.slice(0, 12)})`;
      if (g.checkVersion !== ver.label) cv.checkVersion = ver.label;
      if (pin?.scriptName && pin.contentHash !== ver.hash && pin.scriptName === spec(g).scriptName) cv.checkPin = { ...pin, contentHash: ver.hash };
    }
    g = await patch(g, cv);
    if (verChange) await event(g, "check-changed", { reason: verChange.slice(0, 500) });
    await event(g, "check", { verdict: c.verdict, reason: c.reason, score: c.score ?? null, ...(ver ? { checkVersion: ver.label } : {}) });
    if (gapsChanged && o) await event(g, "gaps", { reason: `${o.coverage}: ${o.gaps!.filter((x: any) => x.state !== "deferred").map((x: any) => `${x.id} ${x.state}`).join(", ") || "no open gaps"}${o.deferred?.length ? `; deferred: ${o.deferred.join(", ")}` : ""}`.slice(0, 500) });
    // An oracle file pin mismatch is policy: the acceptance list changed under the goal (I2).
    // A check script edit no longer lands here (goal-oracle v4).
    if (o?.hitlKind) {
      await hitl(g, o.hitlKind, `Oracle changed under the goal: ${c.reason}. continue = accept the change and re-pin, stop = cancel the goal.`, ["continue", "stop"]);
      return { id: g.id, action: "hitl", reason: o.hitlKind };
    }
    if (g.checkKind === "pr" && !spec(g).number && typeof c.score === "number" && c.score > 0) g = await patch(g, { checkSpec: { ...spec(g), number: c.score } });

    if (c.verdict === "pending") {
      await hitl(g, "manual", `Is this goal met? ${g.objective ?? g.title}`, ["met", "continue", "stop"]);
      return { id: g.id, action: "hitl", reason: "manual" };
    }
    if (holding) {
      // No agent work while holding: the check only re-runs every hold interval.
      if (c.verdict === "met") {
        g = await hold(g, c.reason, false, metText(g, c, o));
        return { id: g.id, action: "holding", reason: c.reason, until: g.nextCheckAt };
      }
      if (c.verdict === "error") {
        if (streak >= 3 && forever) return backoff(g, "error", `holding check failed 3 times running: ${c.reason}`, "holding");
        if (streak >= 3) { await hitl(g, "error", `Holding check failed 3 times running: ${c.reason}`, ["continue", "stop"]); return { id: g.id, action: "hitl", reason: "error" }; }
        await patch(g, { nextCheckAt: new Date(now.getTime() + 10 * 60000).toISOString() });
        return { id: g.id, action: "error", reason: c.reason };
      }
      // v18 hysteresis: a single miss keeps holding and re-checks one hold interval later;
      // only the second miss in a row reopens.
      const misses = num(g.holdMisses, 0) + 1;
      if (misses < 2) {
        const next = new Date(now.getTime() + Math.max(num(g.holdMinutes, 0), 10) * 60000);
        g = await patch(g, { holdMisses: misses, nextCheckAt: next.toISOString() });
        await event(g, "hold", { verdict: c.verdict, reason: `missed once while holding, still holding; reopens only if the re-check at ${bcn(next)} misses too: ${c.reason}`.slice(0, 500), score: c.score ?? null });
        return { id: g.id, action: "holding", reason: `miss ${misses}/2`, until: next.toISOString() };
      }
      // Second miss in a row: reopen as a new episode. Iterations and spend carry over (v18), so a
      // flapping goal does not get a fresh budget per flap.
      const recent = dates(g.reopenedAt).filter((d) => d.getTime() >= now.getTime() - 7 * 86400000);
      recent.push(now);
      const ep = num(g.episode, 1) + 1;
      g = await patch(g, { status: "active", refunds: 0, holdMisses: 0, sameReasonStreak: 1, episode: ep, reopenedAt: recent.map((d) => d.toISOString()), heldSince: null, nextCheckAt: null });
      await event(g, "reopen", { verdict: c.verdict, reason: `episode ${ep}, reopen ${recent.length} in 7 days, after 2 misses in a row: ${c.reason}`.slice(0, 500), score: c.score ?? null });
      await notify(g, "slipped", `slipped:ep${ep - 1}`, `Goal slipped: ${titleOf(g)}. ${clip(clean(c.reason), 600)}`);
      if (recent.length >= 3 && forever) return backoff(g, "unstable", `reopened ${recent.length} times in 7 days. Last miss: ${c.reason}`, "cooldown");
      if (recent.length >= 3) {
        await hitl(g, "unstable", `Reopened ${recent.length} times in 7 days, so the fix is not sticking. Last miss: ${c.reason}. Continue another episode or stop?`, ["continue", "stop", "met"]);
        return { id: g.id, action: "hitl", reason: "unstable" };
      }
      live = true;
    } else if (c.verdict === "met") {
      if (num(g.holdMinutes, 0) > 0) {
        g = await hold(g, c.reason, true, metText(g, c, o));
        if (g.parentGoalId) parents.add(g.parentGoalId);
        return { id: g.id, action: "holding", reason: c.reason, until: g.nextCheckAt };
      }
      g = await patch(g, { status: "met", nextCheckAt: null, ...clr(g) });
      await event(g, "met", { reason: c.reason, score: c.score ?? null });
      await notify(g, "met", `met:ep${num(g.episode, 1)}`, metText(g, c, o));
      if (g.parentGoalId) parents.add(g.parentGoalId);
      return { id: g.id, action: "met", reason: c.reason };
    }
    if (!live) return { id: g.id, action: "checked", verdict: c.verdict, reason: c.reason };

    if (c.verdict === "error") {
      if (streak >= 3 && forever) return backoff(g, "error", `check failed 3 times running: ${c.reason}`, "cooldown");
      if (streak >= 3) { await hitl(g, "error", `Check failed 3 times running: ${c.reason}`, ["continue", "stop"]); return { id: g.id, action: "hitl", reason: "error" }; }
      g = await patch(g, { nextCheckAt: new Date(now.getTime() + 10 * 60000).toISOString() });
      return { id: g.id, action: "error", reason: c.reason };
    }

    // I7: before iteration 1, every in-scope item must return a result (pass or fail).
    if (o && g.workMode !== "none" && num(g.iterations, 0) === 0 && !(await activationOk(g))) {
      const tag = `[activation:ep${num(g.episode, 1)}]`;
      if (o.missing?.length) {
        const next = new Date(now.getTime() + 30 * 60000);
        g = await patch(g, { nextCheckAt: next.toISOString() });
        await event(g, "control", { reason: `${tag} blocked: no verifier result for ${o.missing.join(", ")}; no work dispatched, next check ${bcn(next)}`.slice(0, 500) });
        return { id: g.id, action: "control", missing: o.missing, until: next.toISOString() };
      }
      claimed.add(`activation:${g.id}`);
      await event(g, "control", { reason: `${tag} ok: all ${o.inCount} in-scope items returned a result` });
    }
    // I5: manual oracle items are asked once, in a single card, when nothing else is open.
    if (o?.manual?.length && !o.unmet?.length && (o.unverified ?? []).every((id) => o.manual!.includes(id))) {
      await hitl(g, "accept", `Accept the manual oracle items? ${o.manual.join(", ")}. Everything else passes (${o.coverage}). met = accept, continue = keep working, stop = cancel.`, ["met", "continue", "stop"]);
      return { id: g.id, action: "hitl", reason: "accept" };
    }

    const dl = parseDate(g.deadline);
    if (forever) {
      // No lifetime iteration or budget stop, and no HITL. A deadline still ends it (paused).
      if (dl && now > dl) {
        g = await patch(g, { status: "paused", nextCheckAt: null });
        await event(g, "pause", { reason: `deadline ${bcn(dl)} passed; forever goal paused (no HITL)` });
        return { id: g.id, action: "paused", reason: "deadline" };
      }
      const fcap = weeklyCap(g);
      if (g.workMode !== "none" && fcap > 0) {
        const wk = await weekSpend(g);
        if (wk >= fcap) {
          const next = await capReleaseAt(g, fcap);
          g = await patch(g, { status: "cooldown", nextCheckAt: next.toISOString() });
          await event(g, "cooldown", { reason: `weekly cap: $${wk.toFixed(2)}/$${fcap} spent over 7 days (forever goal, no HITL); next check ${bcn(next)}, when spend drops under the cap` });
          g = await ask(g, "cap", {
            what: `It hit its weekly spending cap: $${wk.toFixed(2)} of $${fcap} spent in the last 7 days, so no worker runs until older spend drops out of that window`,
            need: `Nothing, if that is fine: it resumes by itself on ${bcn(next)}`,
            options: [`Do nothing: it resumes on ${bcn(next)}`, `Raise the weekly cap to $${Math.ceil(fcap * 1.5)} (edit the goal on its page) to let it go on now`, "Pause or archive it: the Pause or Cancel button on the goal page"],
            how: HOW_WAIT,
          }, "cap", capOpts(bcn(next), fcap));
          return { id: g.id, action: "cooldown", reason: "weekly cap", until: next.toISOString() };
        }
      }
      if (g.workMode !== "none" && streak >= 3 && !waitOf(g)) return backoff(g, "stuck", `same reason ${streak} checks running: ${c.reason}`, "cooldown");
    }
    const stops: string[] = [];
    if (!forever) {
    if (g.workMode !== "none" && num(g.iterations, 0) >= num(g.maxIterations, 3)) stops.push(`iterations ${g.iterations}/${g.maxIterations} used`);
    if (num(g.spentUsd, 0) >= num(g.budgetUsd, 5)) stops.push(`budget $${num(g.spentUsd, 0).toFixed(2)}/$${num(g.budgetUsd, 5)} spent`);
    if (dl && now > dl) stops.push(`deadline ${bcn(dl)} passed`);
    const cap = weeklyCap(g);
    if (cap > 0 && g.workMode !== "none") {
      const wk = await weekSpend(g);
      if (wk >= cap) stops.push(`weekly spend $${wk.toFixed(2)}/$${cap} over 7 days`);
    }
    // A goal in a run of waits re-checks an unchanged state by design: not stuck.
    if (g.workMode !== "none" && streak >= 3 && !waitOf(g)) {
      // I5: stuck escalates one model tier and avoids the last worker instead of asking.
      const ti = TIERS.indexOf(String(g.modelTier ?? "regular"));
      if (ti >= 0 && ti < TIERS.length - 1) {
        const rt = jsv(g.routing) ?? {};
        const avoid = [...new Set([...(Array.isArray(rt.avoidAgentIds) ? rt.avoidAgentIds : []), ...(Array.isArray(rt.lastAgentIds) ? rt.lastAgentIds : [])])];
        g = await patch(g, { modelTier: TIERS[ti + 1], sameReasonStreak: 0, routing: { ...rt, avoidAgentIds: avoid } });
        await event(g, "reroute", { reason: `stuck: same reason ${streak} checks running; model tier ${TIERS[ti]} -> ${TIERS[ti + 1]}, avoid ${avoid.map((x: string) => x.slice(0, 8)).join(", ") || "none"}`.slice(0, 500) });
      } else stops.push(`same reason ${streak} checks running: ${c.reason}`);
    }
    }
    if (stops.length) {
      const kind = stops.some((s) => s.startsWith("same reason")) && stops.length === 1 ? "stuck" : "exhausted";
      const question = `${kind === "exhausted" ? `${stopText(g, c, o)} ` : ""}Not met (${c.reason}) and ${stops.join("; ")}. Continue with more iterations or budget, or stop?`;
      await hitl(g, kind, question, ["continue", "stop", "met"], askFor(kind, question, g, { stops, reading: c.reason }));
      return { id: g.id, action: "hitl", reason: stops.join("; ") };
    }

    if (g.workMode === "none") {
      const wait = Math.max(num(g.cooldownMinutes, 0), 10);
      const next = new Date(now.getTime() + wait * 60000);
      g = await patch(g, { status: "cooldown", nextCheckAt: next.toISOString() });
      await event(g, "cooldown", { reason: `no work mode; next check ${bcn(next)}` });
      return { id: g.id, action: "wait", until: next.toISOString() };
    }

    const d = await dispatch(g);
    g = await patch(g, { iterations: num(g.iterations, 0) + 1, inflightTaskIds: d.taskIds, inflightRunId: d.runId ?? "", status: "active", nextCheckAt: null, ...clr(g) });
    await event(g, "dispatch", { reason: `${g.workMode} iteration ${g.iterations}/${capLabel(g)}: ${d.taskIds.join(", ") || d.runId}`.slice(0, 500), taskId: d.taskIds[d.taskIds.length - 1] ?? null, runId: d.runId });
    return { id: g.id, action: "dispatch", taskIds: d.taskIds, runId: d.runId };
  }

  async function safe(g: any, force: boolean) {
    try {
      out.push(await processGoal(g, force));
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 400);
      try { await event(g, "error", { reason: msg }); } catch { /* ignore */ }
      out.push({ id: g.id, action: "error", reason: msg });
    }
  }

  if (a.renderBrief && !a.goalId) return { ok: false, error: "renderBrief needs goalId" };
  if (a.simulate && !(dryRun && a.goalId)) return { ok: false, error: "simulate needs dryRun and goalId" };
  if (dry && a.goalId) {
    const row = await getGoal(a.goalId);
    if (!row) return { ok: false, error: `goal ${a.goalId} not found` };
    await safe({ ...row, ...(a.goalOverride ?? {}) }, a.force ?? true);
    asks.push(...(await sweepAsks(a.goalId)));
  } else if (a.goalId) {
    const g = await getGoal(a.goalId);
    if (!g) return { ok: false, error: `goal ${a.goalId} not found` };
    if (a.renderBrief) {
      const rg = { ...g, ...(a.goalOverride ?? {}) };
      const briefs = rg.workMode === "rpi"
        ? [brief(rg, "Phase 1/3 research: find out what the next step toward the objective needs. Put findings (or an agent-fs doc link) in your output.")]
        : [brief(rg, "")];
      return { ok: true, renderBrief: true, goalId: g.id, approvedActions: rg.approvedActions ?? null, rules: rulesLine(rg), briefs };
    }
    if (dryRun) {
      const s = await settlement(a.inflightTaskIds ? { ...g, inflightTaskIds: a.inflightTaskIds, inflightRunId: "" } : g);
      return { ok: true, dryRun: true, goalId: g.id, settlement: s };
    }
    natives.push(...(await sweepNative(g.id)));
    gates.push(...(await sweepGates(g.id)));
    // v21: withdraw the request in the same tick the gate is auto-answered, so its button is never live on a closed wait.
    if (gates.some((x) => x.action === "answered")) natives.push(...(await sweepNative(g.id)));
    await safe(gates.some((x) => x.action === "answered") ? await getGoal(g.id) : g, a.force ?? true);
    asks.push(...(await sweepAsks(g.id)));
  } else {
    natives.push(...(await sweepNative()));
    gates.push(...(await sweepGates()));
    for (const id of new Set(gates.filter((x) => x.action === "answered").map((x) => String(x.goalId)))) natives.push(...(await sweepNative(id)));
    const goals = [...(await rows("goal", { status: "active" })), ...(await rows("goal", { status: "cooldown" })), ...(await rows("goal", { status: "holding" }))];
    for (const g of goals) await safe(g, false);
    asks.push(...(await sweepAsks()));
  }
  for (const pid of parents) {
    let p: any;
    try { p = await getGoal(pid); } catch (e: any) { out.push({ id: pid, action: "error", reason: String(e?.message ?? e).slice(0, 400) }); continue; }
    if (p && (p.status === "active" || p.status === "cooldown")) await safe(p, true);
  }
  const base: any = { ok: true, at: now.toISOString(), processed: out.length, results: out, gates, asks: asks.filter((x) => x.action !== "skip"), requests: natives.filter((x) => x.action !== "waiting"), notifications: notes };
  if (dry) { base.dryRun = true; base.writes = writes; }
  return base;
}



