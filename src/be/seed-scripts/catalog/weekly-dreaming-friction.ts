import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import {
  allRows,
  cell,
  countRows,
  degraded,
  fileUrl,
  ownWords,
  prevRun,
  q,
  readJson,
  resolveWin,
  rowsByIds,
  setting,
  tailSql,
  type Win,
  writeChecked,
} from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  trackedUserId: z.string().optional().describe("Swarm user id of the person whose messages and requests are tracked. Required"),
  dmTarget: z.string().optional().describe("Slack user, DM or channel id that gets the weekly message. Required"),
  approverUserId: z.string().optional().describe("Swarm user id that approves skill installs. Empty: drafts are written, nothing is installed"),
  agentFsOrgId: z.string().optional().describe("agent-fs org. Empty: the swarm's default"),
  agentFsDriveId: z.string().optional().describe("agent-fs drive. Empty: the swarm's default"),
  appUrl: z.string().optional().describe("Dashboard base URL for links. Empty: ids and paths without links"),
  runId: z.string().optional().describe("Workflow run whose saved settings these are. Set by the workflow"),
  win: z.any().optional().describe("Override the window with { runDate, windowStart, windowEnd }"),
  baselineWeeks: z.number().int().positive().optional(),
});

/**
 * First step of the run: check the settings, then build the window every later step receives.
 * A problem throws, so the run stops here, before any lane reads, writes or sends.
 */
async function settingsAndWindow(a: z.infer<typeof argsSchema>, ctx: any): Promise<Win> {
  const problems: string[] = [];
  const tracked = setting(a.trackedUserId);
  const dmTarget = setting(a.dmTarget);
  const approver = setting(a.approverUserId);
  if (!tracked) problems.push("trackedUserId is empty: set the swarm user id of the person to track");
  if (!dmTarget) problems.push("dmTarget is empty: set the Slack user, DM or channel id that gets the weekly message");
  else if (!/^[UWDCG][A-Z0-9]{5,}$/.test(dmTarget)) problems.push(`dmTarget "${dmTarget}" is not a Slack user, DM or channel id`);
  for (const [name, id] of [["trackedUserId", tracked], ["approverUserId", approver]]) {
    if (id && !(await q(ctx, `SELECT id FROM users WHERE id = $1`, [id])).length) problems.push(`${name} "${id}" is not a user of this swarm`);
  }

  // The run writes memories, sends the message and installs skills as the lead, so the lead also judges the memory lane.
  const info: any = await ctx.swarm.agent_info();
  const me = info?.data ?? info;
  if (!me?.id || !me.isLead) problems.push("the run does not act as the lead: start it with the weekly-dreaming schedule, or trigger it as the lead");

  // Any agent can edit a workflow's input, and these settings steer what the lead reads, sends and installs. A retry keeps
  // the input its run started with, so a later save by the lead must not approve it.
  const runId = setting(a.runId);
  if (runId) {
    const [saved] = await q(ctx, `SELECT r."startedAt", w."lastUpdatedAt", w."updatedByAgentId" AS editor, e."isLead" FROM workflow_runs r JOIN workflows w ON w.id = r."workflowId" LEFT JOIN agents e ON e.id = w."updatedByAgentId" WHERE r.id = $1`, [runId]);
    if (!saved) problems.push(`run ${runId} was not found`);
    else if (saved.editor && !Number(saved.isLead)) problems.push(`the workflow was last saved by agent ${saved.editor}, which is not a lead: check every setting, then save the workflow as the lead or a person and start a new run`);
    else if (new Date(saved.lastUpdatedAt) > new Date(saved.startedAt)) problems.push("the workflow was saved after this run started: start a new run");
  }

  try {
    await ctx.fs.readdir("/afs");
  } catch (e: any) {
    problems.push(`agent-fs does not answer for the lead, and every lane reads and writes there: ${String(e?.message ?? e).slice(0, 300)}`);
  }
  const configured = (key: string) => {
    const v = ctx.swarm.config.get(key);
    return v ? String(ctx.stdlib.Redacted.value(v)).trim() : "";
  };
  const place: Record<string, string> = {};
  for (const [name, input, key] of [
    ["agentFsOrgId", setting(a.agentFsOrgId), "AGENT_FS_DEFAULT_ORG_ID"],
    ["agentFsDriveId", setting(a.agentFsDriveId), "AGENT_FS_DEFAULT_DRIVE_ID"],
  ] as const) {
    const own = configured(key);
    // Scripts can only reach the lead's default drive, so another drive would split the scripts from the judges.
    if (input && own && input !== own) problems.push(`${name} is not the lead's default (${key}): scripts can only write to that default, so change ${key} or leave ${name} empty`);
    place[name] = input || own;
  }
  if (!!setting(a.agentFsOrgId) !== !!setting(a.agentFsDriveId)) problems.push("set both agentFsOrgId and agentFsDriveId, or neither");
  if (problems.length) {
    throw new Error(`WEEKLY_DREAMING_SETTINGS: the run stopped before it wrote or sent anything. Fix the input of the weekly-dreaming workflow: ${problems.map((p, i) => `(${i + 1}) ${p}`).join("; ")}`);
  }

  const appUrl = setting(a.appUrl).replace(/\/+$/, "");
  const known = place.agentFsOrgId && place.agentFsDriveId;
  return {
    ...resolveWin(a),
    trackedUserId: tracked,
    dmTarget,
    approverUserId: approver,
    memoryJudgeAgentId: String(me.id),
    appUrl,
    filesUrl: appUrl && known ? `${appUrl}/file/~/${place.agentFsOrgId}/${place.agentFsDriveId}/` : "",
    afsFlags: known ? `--org ${place.agentFsOrgId} --drive ${place.agentFsDriveId}` : "",
  };
}

// First matching rule wins. The match is a hint for the judge and a same-method trend line, never the label.
const RULES: Array<{ code: string; label: string; re: RegExp }> = [
  { code: "claimed-done", label: "Claimed done without verifying", re: /\b(did you (even )?(check|test|verify)|is (it|this) (really )?(live|deployed|merged|working)\??|not (actually )?(done|fixed|deployed|merged)|you said (it was|it's) (done|fixed)|still (not )?(broken|failing))\b/i },
  { code: "unclear", label: "Unclear reply: jargon, no bottom line", re: /\b(what do you mean|in plain (terms|english|words)|i don'?t (understand|get it)|eli5|explain (it|this) (simpler|better)|too (much )?jargon|unclear)\b/i },
  { code: "too-long", label: "Too long or sloppy", re: /\b(too (long|verbose)|tl;?dr\??|shorter|more concise|wall of text)\b/i },
  { code: "missing-link", label: "Missing or broken deliverable link", re: /\b(where('?s| is) the (link|file|pr|page|report)|share the (link|file)|no link|link (is )?broken|can'?t open)\b/i },
  { code: "silent", label: "Went silent or stalled, so the person had to chase", re: /^(\?+|status\??|any (update|news)s?\??|ping|still (working|on it)\??|so\?+|and\?+|update\?+)$|\b(any update|still waiting|what happened (to|with)|did you forget|you stopped|stuck\?)(?!\w)/i },
  { code: "handed-back", label: "Handed work back or asked needlessly", re: /\b(do it yourself|you (can|could) (do|set|check) (it|that|this) yourself|why are you asking|just do it|don'?t ask me|you have (the )?access)\b/i },
  { code: "built-new", label: "Built new instead of using what exists", re: /\b(we already have|there('?s| is) already|use the existing|reuse|why (a |did you build )?new|duplicate of)\b/i },
  { code: "different-question", label: "Answered a different question or dropped part of it", re: /\b(not what i (asked|meant|said)|i (asked|said|meant)\b|you (missed|ignored|forgot)|that'?s not (it|what)|wrong (question|thing)|re-?read)\b/i },
  { code: "ignored-rule", label: "Ignored a known rule or preference", re: /\b(i (told|asked) you|again\?|how many times|remember (that|to)|as i said|never do|stop doing|don'?t do that)(?!\w)/i },
  { code: "shipped-bug", label: "Shipped a bug in something agents built", re: /\b(broken|bug(gy)?|doesn'?t work|does not work|not working|it fails|errors? (on|when)|crash(es|ed)?|blank (page|screen)|regress(ed|ion))\b/i },
  { code: "low-quality", label: "Low quality visual or creative output", re: /\b(ugly|looks (bad|off|weird)|not (good|nice) enough|meh|low quality|make it (nicer|better|prettier))\b/i },
  { code: "wrong-diagnosis", label: "Shallow investigation or wrong diagnosis", re: /\b(are you sure|that'?s wrong|wrong|not true|incorrect|dig deeper|investigate (more|properly)|root cause)\b/i },
  { code: "acted-without-asking", label: "Acted without asking", re: /\b(why did you (merge|delete|post|send|close|push)|who (told|asked) you|i didn'?t ask|revert (it|that|this))\b/i },
  { code: "infra-broke", label: "Platform, CI or automation broke", re: /\b(ci (is )?(red|failing|broken)|workflow (is )?(failing|broken|stuck)|schedule (didn'?t|did not) run|deploy (failed|is broken))\b/i },
  { code: "generic-frustration", label: "Generic frustration marker", re: /\b(wtf|why tf|ffs|seriously\?|come on|pls fix|fix (it|this) pls|why (is|are) (it|this|you) still)(?!\w)/i },
];
const POS_CONTROL = "are you sure? did you even check it's deployed";
const NEG_CONTROL = "ok that makes sense, do we have enough data for it?";

function classify(text: string): { code: string; label: string } | null {
  const hit = RULES.find((r) => r.re.test(text.trim()));
  return hit ? { code: hit.code, label: hit.label } : null;
}

/** Own words, minus lines other people typed into the same buffered Slack message. */
function cleanText(raw: string, source: string, slackIds: string[]): string {
  let t = ownWords(raw, source);
  if (slackIds.length && /<@[UW][A-Z0-9]+\|[^>]+>:/.test(t)) {
    const own = t.split(/(?=<@[UW][A-Z0-9]+\|[^>]+>:)/).filter((p) => slackIds.some((id) => p.startsWith(`<@${id}|`)));
    if (own.length) t = own.join("\n");
  }
  return t.replace(/<@[UW][A-Z0-9]+\|[^>]+>:\s*/g, "").replace(/\s+/g, " ").trim();
}

const PRED = `"requestedByUserId" = $1 AND "createdAt" >= $2 AND "createdAt" < $3 AND "creatorAgentId" IS NULL
  AND source IN ('slack', 'chat', 'ui') AND ("taskType" IS NULL OR "taskType" = 'chat-inbound')`;

async function main(a: z.infer<typeof argsSchema>, ctx: ScriptContext, win: Win) {
  const weeks = a.baselineWeeks ?? 8;
  const baseFrom = new Date(Date.parse(win.windowStart) - weeks * 7 * 86400000).toISOString();
  const slackIds = (await q(ctx, `SELECT "externalId" AS id FROM user_external_ids WHERE kind = 'slack' AND "userId" = $1`, [win.trackedUserId])).map((r) => String(r.id));

  const pull = async (from: string, to: string) => {
    const params = [win.trackedUserId, from, to];
    const expected = await countRows(ctx, `agent_tasks WHERE ${PRED}`, params);
    const rows = await allRows(ctx, `SELECT id, source, "createdAt", ${tailSql("task", 1500)} AS t FROM agent_tasks WHERE ${PRED}`, params);
    return { expected, rows };
  };
  const cur = await pull(win.windowStart, win.windowEnd);
  const base = await pull(baseFrom, win.windowStart);

  const parsed = cleanText(`<thread_context>x</thread_context>\n\n[Thread follow-up: 2 messages buffered]\n\n<@U0OTHER1|Someone>: are you sure?\n<@U0OWNER1|Owner>: ${NEG_CONTROL}`, "slack", ["U0OWNER1"]);
  const controls: any = {
    positiveControlOk: classify(POS_CONTROL) !== null,
    negativeControlOk: classify(NEG_CONTROL) === null,
    parseControlOk: parsed === NEG_CONTROL,
    // The current window can gain a row while this runs, so allow a small gap.
    windowEvidence: { rowsRead: cur.rows.length, countStar: cur.expected, ok: Math.abs(cur.rows.length - cur.expected) <= 3 },
    baselineEvidence: { rowsRead: base.rows.length, countStar: base.expected, ok: Math.abs(base.rows.length - base.expected) <= 3 },
  };
  controls.ok = controls.positiveControlOk && controls.negativeControlOk && controls.parseControlOk && controls.windowEvidence.ok && controls.baselineEvidence.ok;
  if (!controls.ok) throw new Error(`FRICTION_CONTROLS_FAILED: ${JSON.stringify(controls)}`);

  const label = (rows: any[]) =>
    rows
      .map((r) => {
        const text = cleanText(String(r.t ?? ""), r.source, slackIds);
        return { id: String(r.id), source: r.source, at: new Date(r.createdAt).toISOString(), text, hit: classify(text) };
      })
      .filter((m) => m.text.length > 0)
      .sort((x, y) => (x.at < y.at ? -1 : 1));
  const curM = label(cur.rows);
  const baseM = label(base.rows);
  const hits = (ms: any[]) => ms.filter((m) => m.hit).length;
  const rate = (ms: any[]) => (ms.length ? (100 * hits(ms)) / ms.length : 0);
  const countCode = (ms: any[], code: string) => ms.filter((m) => m.hit?.code === code).length;
  const per100 = (n: number, ms: any[]) => +(ms.length ? (100 * n) / ms.length : 0).toFixed(2);

  const weekly = Array.from({ length: weeks }, (_, i) => {
    const from = Date.parse(baseFrom) + i * 7 * 86400000;
    const ms = baseM.filter((m) => Date.parse(m.at) >= from && Date.parse(m.at) < from + 7 * 86400000);
    return { weekStart: new Date(from).toISOString().slice(0, 10), messages: ms.length, corrections: hits(ms), ratePct: +rate(ms).toFixed(1) };
  });
  const top = RULES.map((r) => ({ code: r.code, label: r.label, count: countCode(curM, r.code) }))
    .filter((t) => t.count > 0)
    .sort((x, y) => y.count - x.count)
    .slice(0, 5)
    .map((t) => {
      const ex = curM.find((m) => m.hit?.code === t.code)!;
      return { ...t, per100: per100(t.count, curM), baselinePer100: per100(countCode(baseM, t.code), baseM), quote: ex.text.slice(0, 160), taskId: ex.id };
    });

  const pr = await prevRun(ctx, win, "friction.json");
  const prev = pr ? await readJson(ctx, `${pr.dir}friction.json`) : undefined;
  const curRate = rate(curM);
  const baseRate = rate(baseM);
  const summary = {
    runDate: win.runDate,
    window: { start: win.windowStart, end: win.windowEnd },
    messages: curM.length,
    corrections: hits(curM),
    ratePct: +curRate.toFixed(1),
    baseline: { weeks, messages: baseM.length, corrections: hits(baseM), ratePct: +baseRate.toFixed(1), weekly },
    lastWeek: prev ? { runDate: pr!.date, gapDays: pr!.gapDays, messages: prev.messages, corrections: prev.corrections, ratePct: prev.ratePct } : null,
    top,
    method: "lexicon-v1",
  };

  const pp = (n: number) => n.toFixed(1);
  const md = [
    `# Friction, week ending ${win.runDate}`, ``,
    `## tl;dr`, ``,
    `- The tracked person typed **${curM.length}** messages in the window. The keyword rules flag **${summary.corrections}** as corrections (**${pp(curRate)}%**).`, ``,
    `- Same method over the previous ${weeks} weeks: ${hits(baseM)} of ${baseM.length} (${pp(baseRate)}%). This week is ${curRate === baseRate ? "the same" : `${curRate > baseRate ? "higher" : "lower"} by ${pp(Math.abs(curRate - baseRate))} points`}.`, ``,
    `- Previous run${pr ? ` (${pr.date}, ${pr.gapDays} days earlier)` : ""}: ${prev ? `${prev.corrections} of ${prev.messages} (${pp(prev.ratePct)}%)` : "no earlier weekly friction file"}.`, ``,
    `## Top causes this week`, ``,
    `| # | Cause | Count | Per 100 messages | Baseline per 100 | Example |`,
    `|---|---|---|---|---|---|`,
    ...top.map((t, i) => `| ${i + 1} | ${t.label} | ${t.count} | ${t.per100} | ${t.baselinePer100} | "${cell(t.quote, 160)}" |`), ``,
    `## Weekly series (same method)`, ``,
    `| Week start | Messages | Corrections | Rate |`,
    `|---|---|---|---|`,
    ...weekly.map((w) => `| ${w.weekStart} | ${w.messages} | ${w.corrections} | ${w.ratePct}% |`),
    `| this window | ${curM.length} | ${summary.corrections} | ${pp(curRate)}% |`, ``,
    `## Method`, ``,
    `- Rows: tasks the tracked person started from Slack, chat or the dashboard. Thread context and page context are removed.`, ``,
    `- A correction is the first match of ${RULES.length} keyword rules. Keywords miss most corrections and also flag messages that are not one, so read the rate as a trend and compare it only with the same-method baseline. The judged rate is in friction-judge.md.`, ``,
    `- Controls: ${cur.rows.length} window rows read of ${cur.expected} counted, ${base.rows.length} baseline rows of ${base.expected}. The parser and classifier controls pass.`, ``,
  ].join("\n");

  // The judge gets the full text and the agent turn each message answered, not the 1500-character tail.
  const full = new Map((await rowsByIds(ctx, `SELECT id, ${tailSql("task", 8000)} AS t FROM agent_tasks WHERE id`, curM.map((m) => m.id))).map((r) => [String(r.id), String(r.t ?? "")]));
  const judgeInput = {
    runDate: win.runDate,
    window: summary.window,
    codes: RULES.map((r) => ({ code: r.code, label: r.label })),
    messages: curM.map((m) => {
      const raw = full.get(m.id) ?? "";
      const thread = raw.match(/<thread_context>([\s\S]*)<\/thread_context>/)?.[1];
      return { id: m.id, at: m.at, source: m.source, text: cleanText(raw, m.source, slackIds).slice(0, 3000) || m.text, agentTurn: thread ? thread.replace(/\s+/g, " ").trim().slice(-1500) : null, lexicon: m.hit?.code ?? null };
    }),
  };

  const file = `${win.outDir}friction.md`;
  await writeChecked(ctx, `${win.outDir}friction-messages.json`, JSON.stringify(judgeInput));
  await writeChecked(ctx, file, md);
  await writeChecked(ctx, `${win.outDir}friction.json`, JSON.stringify(summary, null, 2));
  return {
    ok: true, file, link: fileUrl(win, file), judgeInput: `${win.outDir}friction-messages.json`,
    messages: summary.messages, corrections: summary.corrections, ratePct: summary.ratePct, baselineRatePct: summary.baseline.ratePct,
    lastWeek: summary.lastWeek, top: top.map((t) => ({ code: t.code, count: t.count })), controls,
  };
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  const a = argsSchema.parse(rawArgs ?? {});
  const win = await settingsAndWindow(a, ctx);
  return { ...(await degraded("friction", () => main(a, ctx, win))), win };
}
