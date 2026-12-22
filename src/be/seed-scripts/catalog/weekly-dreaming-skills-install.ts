import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { flag, kvGet, kvSet, laneValue, q, readText, resolveWin, sha256, toolError, toolOk, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  approval: z.any().optional().describe("Output of the approval step"),
  approvalQuiet: z.any().optional().describe("Output of the approval step of a run without Slack messages"),
  prep: z.any().optional().describe("Output of weekly-dreaming-skills-prep"),
  dryRun: z.any().optional(),
});

/** An installed skill is no longer a draft, so its `status:` line goes. */
function withoutStatus(md: string): string {
  return md.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, (fm) => fm.replace(/^status:.*\n/m, ""));
}

/** Runs after the approval on every outcome. Installs only when it was approved, and only the ticked drafts. */
export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  const a = argsSchema.parse(rawArgs ?? {});
  const win = resolveWin(a);
  const key = `weekly/skills/${win.runDate}`;
  if (flag(a.dryRun) === true) return { status: "dry-run", runDate: win.runDate, installed: 0, results: [] };
  const before = await kvGet(ctx, key);
  if (before?.status === "done") return { ...before, replayed: true };

  const loud = laneValue(a.approval);
  const answer = loud.ok ? loud : laneValue(a.approvalQuiet);
  const hitl: any = answer.ok ? answer.value : {};
  const status = String(hitl?.status ?? "missing");
  const requestId = typeof hitl?.requestId === "string" ? hitl.requestId : null;
  const approved = status === "approved" && hitl?.responses?.approve?.approved === true;
  const ticked: string[] = Array.isArray(hitl?.responses?.drafts) ? hitl.responses.drafts.map(String) : [];
  const drafts: any[] = laneValue(a.prep).value?.drafts ?? [];
  const liveSkill = async (name: string) => (await q(ctx, `SELECT id FROM skills WHERE name = $1 AND scope IN ('swarm', 'global') LIMIT 1`, [name]))[0]?.id ?? null;

  const results: any[] = [];
  for (const slug of approved ? ticked : []) {
    const d = drafts.find((x) => x.slug === slug);
    const result: any = { slug, name: d?.name ?? null, installed: false, skillId: null, reason: null, failed: false };
    results.push(result);
    if (!d) { result.reason = "not one of this run's drafts"; continue; }
    try {
      const md = await readText(ctx, d.draftPath);
      result.skillId = await liveSkill(d.name);
      if (result.skillId) { result.reason = "already exists"; continue; }
      if (!md) throw new Error("draft file missing");
      // Every agent can write to the drive, so only the bytes that skills-prep read before the approval are installed.
      if ((await sha256(md)) !== d.sha256) throw new Error("the draft file changed after the approval opened");
      const res: any = await ctx.swarm.skill_create({ content: withoutStatus(md), scope: "swarm" });
      if (!toolOk(res)) throw new Error(toolError(res));
      result.skillId = await liveSkill(d.name);
      if (!result.skillId) throw new Error("no skill row after the create");
      result.installed = true;
    } catch (e: any) {
      result.failed = true;
      result.reason = String(e?.message ?? e).slice(0, 300);
    }
  }

  const slugs = drafts.map((d) => d.slug);
  const out = {
    status: "done", runDate: win.runDate, approvalStatus: status, approved, requestId,
    approvalLink: requestId && win.appUrl ? `${win.appUrl}/approval-requests/${requestId}` : null,
    ticked, installed: results.filter((r) => r.installed).length, results, drafts,
    // skills-prep holds these back for 4 weeks. An approve with nothing ticked declines nothing.
    declined: approved ? (ticked.length ? slugs.filter((s) => !ticked.includes(s)) : []) : ["rejected", "timeout"].includes(status) ? slugs : [],
    finishedAt: new Date().toISOString(),
  };
  await kvSet(ctx, key, out);
  await writeChecked(ctx, `${win.outDir}skills-install.json`, JSON.stringify(out, null, 2));
  const report = await readText(ctx, `${win.outDir}report.md`);
  if (report && !report.includes("## Skill approval outcome")) {
    const outcome = `- ${out.approvalLink ? `[Approval](${out.approvalLink})` : "Approval"}: ${status}. ${approved ? `Ticked ${ticked.length}, installed ${out.installed}` : "Nothing installed"}.`;
    const lines = results.map((r) => `- ${r.slug}: ${r.installed ? `installed as swarm skill ${r.name}` : `not installed (${r.reason})`}`);
    await writeChecked(ctx, `${win.outDir}report.md`, `${[report.trimEnd(), "", "## Skill approval outcome", "", outcome, ...lines].join("\n")}\n`);
  }
  const failed = results.filter((r) => r.failed);
  if (failed.length) throw new Error(`SKILLS_INSTALL_FAILED: ${JSON.stringify(failed).slice(0, 500)}`);
  return out;
}
