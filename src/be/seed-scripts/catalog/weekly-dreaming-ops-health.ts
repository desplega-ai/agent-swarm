import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { afs, allRows, cell, countRows, degraded, fileUrl, NOT_EXTENSION, q, readJson, resolveWin, ROOT, rowsByIds, taskMd, utcTime, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  idleDays: z.number().int().positive().optional(),
});

/** Ids and numbers folded, so the same failure from different tasks groups together. */
const signature = (v: unknown) =>
  String(v ?? "")
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, "<id>")
    .replace(/[0-9]+/g, "N")
    .replace(/\s+/g, " ")
    .slice(0, 70);

/** Report-only: nothing here is disabled or deleted. */
async function main(a: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const win = resolveWin(a);
  const s = win.windowStart;
  const e = win.windowEnd;
  const idleDays = a.idleDays ?? 30;
  const daysBefore = (n: number) => new Date(Date.parse(e) - n * 86400000).toISOString();

  // Skills, schedules, scripts and workflows that look unused, broken or left over.
  const skillCounts = (await q(ctx, `SELECT count(*) FILTER (WHERE "isEnabled") AS enabled, count(*) AS total FROM skills`))[0];
  const idleSkills = await q(ctx, `SELECT s.name FROM skills s WHERE s."isEnabled" AND s.scope IN ('swarm', 'global') AND NOT coalesce(s."systemDefault", false) AND s."createdAt" < $1
      AND NOT EXISTS (SELECT 1 FROM skill_invocations i WHERE i."skillId" = s.id AND i."createdAt" >= $1) ORDER BY s.name LIMIT 500`, [daysBefore(idleDays)]);
  const invocations = await countRows(ctx, `skill_invocations WHERE "createdAt" >= $1 AND "createdAt" < $2`, [s, e]);
  const badSchedules = (await q(ctx, `SELECT name, "consecutiveErrors" AS errors, substr(coalesce("lastErrorMessage", ''), 1, 160) AS msg FROM scheduled_tasks WHERE enabled AND coalesce("consecutiveErrors", 0) >= 2 ORDER BY "consecutiveErrors" DESC LIMIT 20`)).map((r) => ({ ...r, errors: Number(r.errors) }));
  const enabledSchedules = await countRows(ctx, `scheduled_tasks WHERE enabled AND coalesce("scheduleType", '') <> 'one_time'`);
  const scriptRow = (await q(ctx, `SELECT count(*) AS total, count(*) FILTER (WHERE name LIKE 'scratch-%') AS scratch, count(*) FILTER (WHERE name LIKE 'scratch-%' AND "updatedAt" < $1) AS stale FROM scripts`, [daysBefore(14)]))[0];
  const scripts = { total: Number(scriptRow.total), scratch: Number(scriptRow.scratch), scratchStale: Number(scriptRow.stale) };
  const leftover = (await allRows(ctx, `SELECT id, name FROM workflows WHERE enabled`)).filter((w) => /\b(scratch|validate|test|tmp|delete)\b/i.test(String(w.name))).slice(0, 20);

  // Workflow runs that started, and tasks that ended, in the window.
  const lastError = new Map<string, string>();
  for (const r of await allRows(ctx, `SELECT id, "workflowId", substr(coalesce(error, ''), 1, 400) AS error FROM workflow_runs WHERE status = 'failed' AND "startedAt" >= $1 AND "startedAt" < $2`, [s, e])) lastError.set(String(r.workflowId), signature(r.error));
  const wfRuns = (await q(ctx, `SELECT r."workflowId" AS id, max(coalesce(w.name, r."workflowId")) AS name, count(*) AS runs, count(*) FILTER (WHERE r.status = 'failed') AS failed
      FROM workflow_runs r LEFT JOIN workflows w ON w.id = r."workflowId" WHERE r."startedAt" >= $1 AND r."startedAt" < $2 GROUP BY 1 ORDER BY 4 DESC, 3 DESC`, [s, e])).map((r) => ({ name: String(r.name), runs: Number(r.runs), failed: Number(r.failed), sig: lastError.get(String(r.id)) ?? "" }));
  const failing = wfRuns.filter((r) => r.failed >= 2);
  const runs = wfRuns.reduce((x, r) => x + r.runs, 0);
  const failedRuns = wfRuns.reduce((x, r) => x + r.failed, 0);

  const t = (await q(ctx, `SELECT count(*) AS finished, count(*) FILTER (WHERE status = 'failed') AS failed, count(*) FILTER (WHERE status = 'cancelled') AS cancelled, count(*) FILTER (WHERE status = 'superseded') AS superseded
      FROM agent_tasks WHERE "finishedAt" >= $1 AND "finishedAt" < $2`, [s, e]))[0];
  const tasks = { finished: Number(t.finished), failed: Number(t.failed), cancelled: Number(t.cancelled), superseded: Number(t.superseded) };
  const failedTasks = await allRows(ctx, `SELECT id, coalesce("statusKind", '?') AS kind, substr(coalesce("failureReason", ''), 1, 400) AS reason, "finishedAt" FROM agent_tasks WHERE status = 'failed' AND "finishedAt" >= $1 AND "finishedAt" < $2`, [s, e]);
  failedTasks.sort((x, y) => Date.parse(y.finishedAt) - Date.parse(x.finishedAt));
  const kinds = new Map<string, number>();
  const groups = new Map<string, { kind: string; sig: string; n: number; example: string }>();
  for (const r of failedTasks) {
    kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
    const sig = signature(r.reason);
    const g = groups.get(`${r.kind}|${sig}`) ?? { kind: r.kind, sig, n: 0, example: String(r.id) };
    g.n++;
    groups.set(`${r.kind}|${sig}`, g);
  }
  const byKind = [...kinds].map(([kind, n]) => ({ kind, n })).sort((x, y) => y.n - x.n);
  const signatures = [...groups.values()].sort((x, y) => y.n - x.n).slice(0, 15);

  // Did earlier weekly changes stick? Skills it installed and memories it edited.
  const past = ((await ctx.fs.readdir(afs(ROOT)).catch(() => [])) as string[]).map((n) => String(n).replace(/\/$/, "")).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && n < win.runDate).sort().reverse().slice(0, 6);
  const installed: any[] = [];
  const edits: Array<{ runDate: string; memoryId: string }> = [];
  for (const d of past) {
    const install = await readJson(ctx, `${ROOT}/${d}/skills-install.json`);
    for (const r of (install?.results ?? []).filter((x: any) => x.installed && x.skillId)) {
      const row = (await q(ctx, `SELECT s."isEnabled" AS enabled, (SELECT count(*) FROM skill_invocations i WHERE i."skillId" = s.id) AS uses, (SELECT count(DISTINCT i."agentId") FROM skill_invocations i WHERE i."skillId" = s.id) AS agents FROM skills s WHERE s.id = $1`, [r.skillId]))[0];
      installed.push({ runDate: d, slug: r.slug, state: row ? (row.enabled ? "yes" : "disabled") : "deleted", uses: Number(row?.uses ?? 0), agents: Number(row?.agents ?? 0) });
    }
    const applied = await readJson(ctx, `${ROOT}/${d}/apply.json`);
    for (const w of (applied?.writes ?? []).filter((x: any) => x.ok && x.action === "edit")) edits.push({ runDate: d, memoryId: w.memoryId });
  }
  const live = new Map((await rowsByIds(ctx, `SELECT id, "updatedAt" FROM agent_memory WHERE ${NOT_EXTENSION} AND id`, [...new Set(edits.map((x) => x.memoryId))])).map((r) => [String(r.id), Date.parse(r.updatedAt)]));
  const editedMemories = {
    total: edits.length,
    // An edit more than 2 days after the run came from someone else.
    editedAgain: edits.filter((x) => (live.get(x.memoryId) ?? 0) > Date.parse(`${x.runDate}T12:00:00Z`) + 2 * 86400000).length,
    gone: edits.filter((x) => !live.has(x.memoryId)).length,
  };

  // A task can finish while this runs, so allow a small gap.
  const controls = { failedSumOk: Math.abs(failedTasks.length - tasks.failed) <= 3, ok: false };
  controls.ok = controls.failedSumOk;
  if (!controls.ok) throw new Error(`OPS_HEALTH_CONTROLS_FAILED: ${JSON.stringify({ controls, tasks, read: failedTasks.length })}`);

  const idle = idleSkills.map((x) => String(x.name));
  const summary = {
    runDate: win.runDate, window: { start: s, end: e },
    skills: { enabled: Number(skillCounts.enabled), total: Number(skillCounts.total), idle: idle.length, idleDays, invocationsInWindow: invocations, idleList: idle.slice(0, 40) },
    schedules: { enabledRecurring: enabledSchedules, erroring: badSchedules },
    workflows: { runs, failedRuns, failing, leftover },
    scripts, tasks: { ...tasks, byKind, signatures },
    earlierChanges: { installedSkills: installed, editedMemories },
    controls,
  };
  const table = (head: string[], rows: string[][]) => (rows.length ? [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`), ``] : [`None.`, ``]);
  const md = [
    `# Automation and failure health, week ending ${win.runDate}`, ``,
    `Window: ${utcTime(s)} to ${utcTime(e)}. Report-only: nothing here was disabled or deleted.`, ``,
    `## tl;dr`, ``,
    `- Tasks: ${tasks.failed} failed, ${tasks.cancelled} cancelled, ${tasks.superseded} superseded of ${tasks.finished} finished. Workflow runs: ${failedRuns} of ${runs} failed. ${failing.length} workflows fail repeatedly.`, ``,
    `- Skills: ${summary.skills.enabled} enabled. ${idle.length} shared, non-default skills had no use in ${idleDays} days (prune or merge candidates).`, ``,
    `- Schedules: ${badSchedules.length} of ${enabledSchedules} enabled recurring schedules have failed 2 or more runs in a row. Scripts: ${scripts.scratch} scratch-* rows of ${scripts.total}, ${scripts.scratchStale} untouched for 14 days.`, ``,
    `## Failed tasks by cause`, ``,
    `By kind: ${byKind.map((r) => `${r.kind} ${r.n}`).join(", ") || "none"}.`, ``,
    ...table(["Kind", "Signature", "Count", "Latest"], signatures.map((r) => [r.kind, cell(r.sig, 70), String(r.n), taskMd(win, r.example)])),
    `## Workflows with repeated failures`, ``,
    ...table(["Workflow", "Runs", "Failed", "Example error"], failing.map((r) => [cell(r.name, 50), String(r.runs), String(r.failed), cell(r.sig, 70)])),
    ...(leftover.length ? [`Enabled workflows named like scratch or test: ${leftover.map((w) => `\`${cell(w.name, 50)}\``).join(", ")}.`, ``] : []),
    `## Schedules failing in a row`, ``,
    ...table(["Schedule", "Errors in a row", "Last error"], badSchedules.map((r: any) => [cell(r.name, 50), String(r.errors), cell(r.msg, 100)])),
    `## Idle skills (no use in ${idleDays} days, shared, not system default)`, ``,
    idle.length ? `${idle.slice(0, 40).map((n) => `\`${n}\``).join(", ")}${idle.length > 40 ? `, and ${idle.length - 40} more` : ""}.` : "None.", ``,
    `## Did earlier weekly changes stick?`, ``,
    ...table(["Run", "Installed skill", "Still enabled", "Uses", "Agents"], installed.map((x) => [x.runDate, cell(x.slug, 50), x.state, String(x.uses), String(x.agents)])),
    `- Memories edited by the last ${past.length} runs: ${editedMemories.total}. Edited again later: ${editedMemories.editedAgain}. Gone: ${editedMemories.gone}.`, ``,
  ].join("\n");
  const file = `${win.outDir}ops-health.md`;
  await writeChecked(ctx, file, md);
  await writeChecked(ctx, `${win.outDir}ops-health.json`, JSON.stringify(summary, null, 2));
  const first = signatures[0];
  return {
    ok: true, file, link: fileUrl(win, file),
    tasks: { finished: tasks.finished, failed: tasks.failed, topSignature: first ? { kind: first.kind, sig: first.sig, n: first.n } : null },
    workflows: { runs, failedRuns, failing: failing.map((r) => r.name) },
    skills: { enabled: summary.skills.enabled, idle: idle.length }, schedulesErroring: badSchedules.length, scratchScripts: scripts.scratch,
    meta: { installedSkills: installed.length, installedUnused: installed.filter((x) => x.uses === 0).length, editedAgain: editedMemories.editedAgain },
    controls,
  };
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  return await degraded("ops-health", () => main(argsSchema.parse(rawArgs ?? {}), ctx));
}
