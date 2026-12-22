import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { afs, cell, fileMd, fileUrl, laneValue, prevRun, readJson, resolveWin, ROOT, setting, taskMd, utcTime, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  runId: z.string().optional(),
  friction: z.any().optional(),
  memGather: z.any().optional(),
  asksGather: z.any().optional(),
  spend: z.any().optional(),
  ops: z.any().optional(),
  mem: z.any().optional(),
  asks: z.any().optional(),
  frictionJudge: z.any().optional(),
  apply: z.any().optional(),
  verify: z.any().optional(),
});

const ROLLBACK_SCRIPT = "weekly-dreaming-rollback";
const RISKS = ["high", "medium"] as const;
const usd = (n: unknown) => (n === null || n === undefined || Number.isNaN(Number(n)) ? "n/a" : `$${Number(n).toFixed(0)}`);
const shown = (x: unknown) => (x === null || x === undefined ? "–" : String(x));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function delta(cur: unknown, prev: unknown): string {
  if (typeof cur !== "number" || typeof prev !== "number") return "";
  const d = +(cur - prev).toFixed(1);
  return ` (${d > 0 ? "+" : ""}${d} vs previous run)`;
}

/** Why a high or medium finding was not written, in words a person can act on. */
function whyNot(f: any, skipped: Map<string, any>, apply: any, applyOk: boolean): string {
  const guards: Record<string, string> = {
    longterm: "curated /longterm memory: manual only",
    truncated: "longer than the judge saw: manual",
    "multi-chunk": "multi-chunk memory: manual",
    modified: "changed since the gather: judged again next week",
    "delete-cap": "over the weekly delete cap",
    shrink: "rewrite would drop over half the memory: manual",
    exact: "exact edit text not found once in the memory",
  };
  const s = skipped.get(f.memoryId);
  if (s) return guards[s.guard] ?? String(s.reason).slice(0, 80);
  if (!applyOk) return "apply lane failed";
  if (apply.status === "dry-run") return (apply.wouldApply ?? []).some((w: any) => w.memoryId === f.memoryId) ? "dry run: would be applied" : "dry run";
  if (apply.status === "cap-exceeded") return "apply cap exceeded: nothing applied";
  return (apply.writes ?? []).some((w: any) => w.memoryId === f.memoryId) ? "the write failed" : "not selected";
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  const a = argsSchema.parse(rawArgs ?? {});
  const win = resolveWin(a);
  const lanes = {
    friction: laneValue(a.friction), memoryGather: laneValue(a.memGather), asksGather: laneValue(a.asksGather), spend: laneValue(a.spend), opsHealth: laneValue(a.ops),
    memory: laneValue(a.mem), asks: laneValue(a.asks), frictionJudge: laneValue(a.frictionJudge), apply: laneValue(a.apply), verify: laneValue(a.verify),
  };
  const failedLanes = Object.entries(lanes).filter(([, l]) => !l.ok).map(([k]) => k);
  const failure = (k: keyof typeof lanes) => `FAILED: ${cell(lanes[k].error, 300)}`;
  const value = (k: keyof typeof lanes): any => lanes[k].value ?? {};
  const [fr, fj, ap, ve, mg, ag, ak, sp, oh, mv] = [value("friction"), value("frictionJudge"), value("apply"), value("verify"), value("memoryGather"), value("asksGather"), value("asks"), value("spend"), value("opsHealth"), value("memory")];
  const list = (x: any): any[] => (Array.isArray(x) ? x : (x?.findings ?? []));

  const pr = await prevRun(ctx, win, "report.json");
  const prev = pr ? await readJson(ctx, `${pr.dir}report.json`) : undefined;
  const findingsFile = setting(mv.findingsFile) || `${win.outDir}memory-findings.json`;
  const findings = lanes.memory.ok ? list(await readJson(ctx, findingsFile)) : [];
  const judged = lanes.frictionJudge.ok ? await readJson(ctx, setting(fj.judgedFile) || `${win.outDir}friction-judged.json`) : undefined;
  const evidence = lanes.asks.ok ? list(await readJson(ctx, `${win.outDir}asks-skill-evidence.json`)) : [];
  const runId = setting(a.runId) || null;
  const runLink = runId && win.appUrl ? `${win.appUrl}/workflow-runs/${runId}` : null;

  const atRisk = (r: string) => findings.filter((f) => f.risk === r).length;
  const memory = lanes.memory.ok ? { high: atRisk("high"), medium: atRisk("medium"), low: atRisk("low"), total: findings.length } : null;
  const types: Record<string, number> = {};
  for (const f of findings) types[`${f.type}/${f.risk}`] = (types[`${f.type}/${f.risk}`] ?? 0) + 1;
  const written: any[] = (ap.writes ?? []).filter((w: any) => w.ok);
  const skipped = new Map<string, any>((ap.skippedItems ?? []).map((x: any) => [x.memoryId, x]));
  const left = findings
    .filter((f) => RISKS.includes(f.risk) && !written.some((w) => w.memoryId === f.memoryId))
    .map((f) => ({ ...f, why: whyNot(f, skipped, ap, lanes.apply.ok) }))
    .sort((x, y) => RISKS.indexOf(x.risk) - RISKS.indexOf(y.risk));
  const reasons: Record<string, number> = {};
  for (const f of left) reasons[f.why] = (reasons[f.why] ?? 0) + 1;
  const reasonList = Object.entries(reasons).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${n} ${k}`);
  const verifyStatus: string = ve.status ?? (lanes.verify.ok ? "verified" : "failed");
  // A judge that stopped because the keyword pass failed wrote no judged file, so it gives no rate.
  const judgedRate: number | null = judged && Number(judged.messages) > 0 ? Number(judged.ratePct) : null;
  const top = <T,>(xs: T[] | undefined, n: number, f: (x: T) => string) => (xs ?? []).slice(0, n).map(f).join(", ") || "none";

  const tldr = [
    memory
      ? `Memory: ${plural(memory.total, "finding")} (${memory.high} high, ${memory.medium} medium, ${memory.low} low)${delta(memory.total, prev?.memory?.total)}. ${ap.status === "dry-run" ? `Dry run: ${(ap.wouldApply ?? []).length} would be applied` : verifyStatus === "unknown" ? `Apply stopped midway: ${plural(ve.unrecorded.length, "memory", "memories")} changed without a record` : `Applied ${ap.applied ?? 0}, verified ${ve.verified ?? 0}`}. ${left.length} high or medium left for a person.`
      : "Memory: the judge FAILED, nothing applied.",
    judgedRate !== null
      ? `Friction: ${plural(Number(judged.corrections), "correction")} in ${judged.messages} messages, ${judgedRate}%${delta(judgedRate, prev?.friction?.judgedRatePct)}. Keyword proxy: ${fr.ratePct ?? "n/a"}%.`
      : lanes.friction.ok ? `Friction: ${plural(fr.corrections, "correction")} in ${fr.messages} messages, ${fr.ratePct}% by keyword${delta(fr.ratePct, prev?.friction?.ratePct)}. Baseline ${fr.baselineRatePct}%. No judged rate this week.` : "Friction: lane FAILED.",
    lanes.asks.ok
      ? `Asks: ${ag.counts?.asks ?? ak.asks} asks from people, ${plural(Number(ak.newClusters), "new cluster")}, ${plural(evidence.length, "skill draft")}${delta(ag.counts?.asks, prev?.asks?.asks)}.`
      : lanes.asksGather.ok ? `Asks: ${ag.counts?.asks} asks gathered, the drafting lane FAILED.` : "Asks: lane FAILED.",
    lanes.spend.ok ? `Spend: ${usd(sp.totalUsd)} (${sp.deltaPct} vs the week before). ${usd(sp.failedSpendUsd)} on failed or cancelled tasks. Top: ${top<any>(sp.topRoot, 2, (r) => `${r.key} ${usd(r.usd)}`)}.` : "Spend: lane FAILED.",
    lanes.opsHealth.ok ? `Health: ${plural(oh.tasks.failed, "failed task")}, ${oh.workflows.failedRuns} of ${oh.workflows.runs} workflow runs failed, ${oh.schedulesErroring} schedules erroring, ${oh.skills.idle} idle skills.` : "Health: lane FAILED.",
  ];

  const decisions: string[] = [];
  if (["mismatch", "unknown"].includes(verifyStatus) || (verifyStatus === "failed" && written.length)) {
    decisions.push(`Verify could not confirm this run's memory writes (${cell(lanes.verify.error, 120)}). Undo them? Run script ${ROLLBACK_SCRIPT} with {runDate: "${win.runDate}", execute: true}.`);
  } else if (verifyStatus === "partial") {
    decisions.push(`${ve.failedWrites} memory writes failed, and the ${ve.verified} that landed match. The failed ones come back next week. Fix them by hand before that?`);
  }
  if (evidence.length) {
    decisions.push(ap.status === "dry-run"
      ? `Dry run: ${plural(evidence.length, "skill draft")} (${top<any>(evidence, 4, (d) => d.slug)}) to read. A dry run opens no approval and installs nothing.`
      : win.approverUserId ? `Approve or reject ${plural(evidence.length, "skill draft")} (${top<any>(evidence, 4, (d) => d.slug)}) in the ${runLink ? `[approval step](${runLink})` : "approval step of this run"}. Only ticked drafts install.`
      : `${plural(evidence.length, "skill draft")} (${top<any>(evidence, 4, (d) => d.slug)}) cannot be installed from here: approverUserId is not set on the weekly-dreaming workflow.`);
  }
  if (ap.status === "cap-exceeded") decisions.push(`Nothing was written to memory: ${ap.reason}. Work through the findings by hand?`);
  else if (left.length) decisions.push(`${plural(left.length, "high or medium memory finding needs", "high or medium memory findings need")} a person: ${reasonList.slice(0, 3).join("; ")}. Fix by hand or drop?`);
  if (oh.workflows?.failing?.length) decisions.push(`${plural(oh.workflows.failing.length, "workflow fails", "workflows fail")} repeatedly (${top<string>(oh.workflows.failing, 3, (n) => n)}). Open fix tasks?`);
  if (judged?.top3?.[0]) decisions.push(`Ship this friction fix this week? ${cell(judged.top3[0].fix, 320)}`);

  const dated = ((await ctx.fs.readdir(afs(ROOT)).catch(() => [])) as string[]).map((n) => String(n).replace(/\/$/, "")).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && n < win.runDate).sort().reverse().slice(0, 7);
  const history: any[] = [];
  for (const d of dated) history.push(await readJson(ctx, `${ROOT}/${d}/report.json`));
  const json = {
    runDate: win.runDate, generatedAt: new Date().toISOString(), runId, prevRunDate: pr?.date ?? null, failedLanes,
    memory, left: left.length, leftByReason: reasons,
    apply: { status: ap.status ?? null, applied: ap.applied ?? 0, failed: ap.failed ?? 0, skipped: ap.skipped ?? 0, backupKey: ap.backupKey ?? null, byRisk: ap.byRisk ?? {} },
    verify: { status: verifyStatus, claimed: ve.claimed ?? 0, verified: ve.verified ?? 0, byRisk: ve.byRisk ?? {} },
    friction: { messages: fr.messages ?? null, ratePct: fr.ratePct ?? null, baselineRatePct: fr.baselineRatePct ?? null, judgedRatePct: judgedRate },
    asks: { asks: ag.counts?.asks ?? null, newClusters: ak.newClusters ?? null, skillDrafts: evidence.length },
    spend: lanes.spend.ok ? { totalUsd: sp.totalUsd, prevUsd: sp.prevUsd, failedSpendUsd: sp.failedSpendUsd } : null,
    ops: lanes.opsHealth.ok ? { failedTasks: oh.tasks.failed, wfRuns: oh.workflows.runs, wfFailedRuns: oh.workflows.failedRuns, skillsEnabled: oh.skills.enabled } : null,
    tldr, decisions,
  };
  const runs = [json, ...history.filter(Boolean)];
  const pct = (x: unknown) => (x === null || x === undefined ? "–" : `${x}%`);
  const laneFile = (k: keyof typeof lanes, label: string) => (lanes[k].value?.file ? ` ${fileMd(win, label, lanes[k].value.file)}.` : "");

  const md = [
    `# Weekly dreaming, ${win.runDate}`, ``,
    `Window: ${utcTime(win.windowStart)} to ${utcTime(win.windowEnd)}.${pr && pr.gapDays !== 7 ? ` Previous run ${pr.date}, ${plural(pr.gapDays, "day")} earlier.` : ""}${runLink ? ` [Workflow run](${runLink}).` : ""}`, ``,
    `## tl;dr`, ``, ...tldr.flatMap((l) => [`- ${l}`, ``]),
    `## Decisions`, ``, ...(decisions.length ? decisions.flatMap((d, i) => [`${i + 1}. ${d}`, ``]) : [`None this week.`, ``]),
    `## Last ${plural(runs.length, "run")}`, ``,
    `| Run | Memory findings | Applied | Left for a person | Friction (judged / keyword) | Asks | Spend | Failed tasks | Failed workflow runs | Skills enabled |`,
    `|---|---|---|---|---|---|---|---|---|---|`,
    ...runs.map((r) => `| ${r.runDate} | ${shown(r.memory?.total)} | ${shown(r.apply?.applied)} | ${shown(r.left)} | ${pct(r.friction?.judgedRatePct)} / ${pct(r.friction?.ratePct)} | ${shown(r.asks?.asks)} | ${r.spend ? usd(r.spend.totalUsd) : "–"} | ${shown(r.ops?.failedTasks)} | ${r.ops ? `${r.ops.wfFailedRuns} of ${r.ops.wfRuns}` : "–"} | ${shown(r.ops?.skillsEnabled)} |`), ``,
    `## Memory`, ``,
    lanes.memoryGather.ok ? `- Judged ${mg.counts.candidates} of ${mg.counts.store} live swarm memories: ${mg.counts.windowKept} changed in the window, ${mg.counts.slice} from the rotating 1/${mg.counts.sliceMod} slice, ${mg.counts.carried} carried over.` : `- Gather ${failure("memoryGather")}`,
    lanes.memory.ok ? `- Findings by type and risk: ${Object.entries(types).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}. ${fileMd(win, "Findings", findingsFile)}.${laneFile("memory", "Sweep report")}` : `- Judge ${failure("memory")}`,
    lanes.apply.ok ? `- Apply: ${ap.status}. Applied ${ap.applied ?? 0}, failed ${ap.failed ?? 0}, skipped ${ap.skipped ?? 0}.${ap.reason ? ` ${ap.reason}.` : ""}` : `- Apply ${failure("apply")}`,
    `- Verify: ${verifyStatus === "verified" ? `${ve.verified} of ${ve.claimed} writes re-read and match` : verifyStatus === "skipped" ? ve.note : `${verifyStatus}: ${cell(lanes.verify.error, 300)}`}.`, ``,
    ...(written.length ? [
      `| Risk | What changed | Action | Verified |`, `|---|---|---|---|`,
      ...written.map((w) => {
        const f = findings.find((x) => x.id === w.findingId) ?? {};
        const good = ["verified", "partial"].includes(verifyStatus) ? "yes" : (ve.mismatches ?? []).some((m: any) => m.memoryId === w.memoryId) ? "NO" : verifyStatus === "mismatch" ? "yes" : "unknown";
        return `| ${w.risk} | ${cell(f.oldClaim, 110)} → ${cell(f.truth, 110)} | ${w.action}${w.mode ? ` (${w.mode})` : ""} | ${good} |`;
      }), ``,
      `Undo: every row above was backed up before the write. Script \`${ROLLBACK_SCRIPT}\` with {runDate: "${win.runDate}"} shows the plan. Add execute: true to restore.`, ``,
    ] : []),
    ...(left.length ? [
      `High and medium findings not applied (${left.length}): ${reasonList.join("; ")}.`, ``,
      `| Risk | Type | Claim | Truth | Proposed | Why not applied |`, `|---|---|---|---|---|---|`,
      ...left.slice(0, 40).map((f) => `| ${f.risk} | ${f.type} | ${cell(f.oldClaim, 110)} | ${cell(f.truth, 110)} | ${f.action ?? "none"} | ${cell(f.why, 80)} |`), ``,
      ...(left.length > 40 ? [`And ${left.length - 40} more in the findings file.`, ``] : []),
    ] : []),
    `## Friction`, ``,
    judgedRate !== null ? `- Judge: ${judged.corrections} of ${judged.messages} messages are corrections (${judgedRate}%). Top causes: ${top<any>(judged.byCode, 5, (t) => `${t.code} ${t.count}`)}.${laneFile("frictionJudge", "Judge report")}` : lanes.frictionJudge.ok ? `- Judge: no rate. ${cell(fj.summary, 200)}` : `- Judge ${failure("frictionJudge")}`,
    lanes.friction.ok ? `- Keyword proxy: ${fr.corrections} of ${fr.messages} (${fr.ratePct}%), baseline ${fr.baselineRatePct}%. Top: ${top<any>(fr.top, 5, (t) => `${t.code} ${t.count}`)}.${laneFile("friction", "Friction report")}` : `- Keyword proxy ${failure("friction")}`, ``,
    ...(judged?.fixChecks?.length ? [`Did earlier fixes move their cause?`, ``, `| Fix | Causes | This week | Before | Verdict |`, `|---|---|---|---|---|`, ...judged.fixChecks.slice(0, 10).map((c: any) => `| ${cell(c.fix, 60)} | ${cell((c.codes ?? []).join(", "), 40)} | ${shown(c.thisWeek)} | ${shown(c.baseline)} | ${cell(c.verdict, 60)} |`), ``] : []),
    ...(judged?.top3?.length ? [`Proposed fixes:`, ``, ...judged.top3.slice(0, 3).map((t: any, i: number) => `${i + 1}. ${cell(t.fix, 200)}${t.why ? `: ${cell(t.why, 200)}` : ""}${t.taskId ? ` (${taskMd(win, String(t.taskId))})` : ""}`), ``] : []),
    `## Asks`, ``,
    lanes.asksGather.ok ? `- Gathered ${ag.counts.asks} asks: ${ag.counts.toAssign} to group, ${ag.counts.noise} too short to be one. The catalog held ${ag.counts.knownClusters} clusters before this run.` : `- Gather ${failure("asksGather")}`,
    lanes.asks.ok ? `- ${plural(Number(ak.newClusters), "new cluster")}, ${plural(Number(ak.skillDrafts), "skill draft")}, ${plural(Number(ak.workflowDrafts), "workflow draft")}. Repeated and not automated: ${top<string>(ak.flagged, 8, (l) => cell(l, 80))}.${laneFile("asks", "Asks report")}` : `- Drafting ${failure("asks")}`,
    ...evidence.map((d) => `- Skill draft ${fileMd(win, d.slug, String(d.draftPath ?? ""))}: ${cell(d.label)} (${(d.askTaskIds ?? []).length} asks)`),
    `- Last skill approval: ${await lastApproval(ctx, pr)}.`, ``,
    `## Spend`, ``,
    lanes.spend.ok ? `- ${usd(sp.totalUsd)} this week vs ${usd(sp.prevUsd)} (${sp.deltaPct}). Cache reads ${sp.cacheReadPct ?? "n/a"}% of input. Most expensive task: ${sp.topTask ? `${cell(sp.topTask.title, 80)} (${taskMd(win, sp.topTask.id)}), ${usd(sp.topTask.usd)}` : "none"}.${laneFile("spend", "Spend report")}` : `- ${failure("spend")}`, ``,
    `## Automation and failure health`, ``,
    lanes.opsHealth.ok ? `- ${oh.tasks.failed} of ${oh.tasks.finished} finished tasks failed${oh.tasks.topSignature ? ` (most common: ${cell(oh.tasks.topSignature.sig, 70)}, ${oh.tasks.topSignature.n} times)` : ""}. Workflows failing repeatedly: ${top<string>(oh.workflows.failing, 10, (n) => n)}. Skills installed by earlier runs: ${oh.meta.installedSkills}, ${oh.meta.installedUnused} never used.${laneFile("opsHealth", "Health report")}` : `- ${failure("opsHealth")}`, ``,
    `## Lane status`, ``, `| Lane | Status |`, `|---|---|`,
    ...Object.entries(lanes).map(([k, l]) => `| ${k} | ${l.ok ? "ok" : `FAILED (${cell(l.error, 200)})`} |`), ``,
  ].join("\n");

  const file = `${win.outDir}report.md`;
  await writeChecked(ctx, file, md);
  await writeChecked(ctx, `${win.outDir}report.json`, JSON.stringify(json, null, 2));
  return { ok: true, file, link: fileUrl(win, file), tldr, decisions, failedLanes, verifyStatus, left: left.length, skillDrafts: evidence.length, runLink };
}

async function lastApproval(ctx: any, pr: { date: string; dir: string } | null): Promise<string> {
  const last = pr ? await readJson(ctx, `${pr.dir}skills-install.json`) : undefined;
  return last ? `${last.approvalStatus} for the run of ${pr!.date}, installed ${last.installed}` : "none";
}
