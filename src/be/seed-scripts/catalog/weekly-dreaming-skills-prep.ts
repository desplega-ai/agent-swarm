import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { afs, fileMd, flag, isLive, kvSet, laneValue, q, readJson, readText, resolveWin, ROOT, sha256, type Win } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  asks: z.any().optional().describe("Output of the asks judge"),
  dryRun: z.any().optional(),
  postDm: z.any().optional(),
});

const COOL_OFF_DAYS = 28;

function frontmatter(md: string): { name: string | null; description: boolean } {
  const fm = md.replace(/\r\n/g, "\n").match(/^---\s*\n([\s\S]*?)\n---/)?.[1] ?? "";
  return { name: fm.match(/^name:\s*["']?([a-z0-9][a-z0-9-]*)["']?\s*$/m)?.[1] ?? null, description: /^description:\s*\S/m.test(fm) };
}

/** Drafts the approver declined lately: rejected, timed out, or left unticked while others were approved. */
async function declinedLately(ctx: any, win: Win): Promise<Map<string, string>> {
  const since = new Date(Date.parse(win.runDate) - COOL_OFF_DAYS * 86400000).toISOString().slice(0, 10);
  const names: string[] = await ctx.fs.readdir(afs(ROOT)).catch(() => []);
  const out = new Map<string, string>();
  for (const d of names.map((n) => String(n).replace(/\/$/, "")).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && n < win.runDate && n >= since)) {
    for (const slug of (await readJson(ctx, `${ROOT}/${d}/skills-install.json`))?.declined ?? []) out.set(slug, d);
  }
  return out;
}

/** Builds the questions of the one skill approval step. Installs nothing. */
export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  const a = argsSchema.parse(rawArgs ?? {});
  const win = resolveWin(a);
  const asks = laneValue(a.asks);
  const none = (reason: string, extra: any = {}) => ({ runDate: win.runDate, count: 0, drafts: [], notified: false, reason, ...extra });
  if (!asks.ok) return none(`asks lane failed: ${asks.error}`);

  const evidence = await readJson(ctx, `${win.outDir}asks-skill-evidence.json`);
  const declined = await declinedLately(ctx, win);
  const drafts: any[] = [];
  const excluded: any[] = [];
  for (const d of Array.isArray(evidence) ? evidence : []) {
    const slug = String(d?.slug ?? "");
    const draftPath = String(d?.draftPath ?? "");
    const md = draftPath ? ((await readText(ctx, draftPath)) ?? "") : "";
    const { name, description } = frontmatter(md);
    const existing = name ? (await q(ctx, `SELECT id FROM skills WHERE name = $1 AND scope IN ('swarm', 'global') LIMIT 1`, [name])).length > 0 : false;
    const reason = !/^[a-z0-9][a-z0-9-]{1,80}$/.test(slug) ? "bad slug"
      : drafts.some((x) => x.slug === slug || x.name === name) ? "listed twice"
      : declined.has(slug) ? `declined on ${declined.get(slug)}, held back for ${COOL_OFF_DAYS} days`
      : md.length < 200 ? "draft file missing or under 200 characters"
      : md.includes("[REDACTED:") ? "draft carries a scrubber marker"
      : !name || !description ? "frontmatter needs a name and a description"
      : existing ? `skill "${name}" already exists`
      : null;
    if (reason) excluded.push({ slug, reason });
    else drafts.push({ slug, name, label: String(d?.label ?? slug), asks: (d?.askTaskIds ?? []).length, draftPath, sha256: await sha256(md) });
  }

  const out = { excluded, drafts };
  if (!drafts.length) return none("no skill draft to approve", out);
  if (flag(a.dryRun) === true) return none(`dry run: ${drafts.length} drafts, no approval opened`, { excluded, wouldAsk: drafts });
  if (!win.approverUserId) return none("approverUserId is not set, so no approval was opened and nothing is installed", { excluded, wouldAsk: drafts });

  const description = [
    `Weekly dreaming drafted these skills from repeated asks. Tick the ones to install as swarm skills, which every agent gets. Approve installs only the ticked drafts. Reject, or no answer in 6 days, installs nothing. A draft whose file changes after this message is not installed.`, ``,
    ...drafts.map((d) => `- ${fileMd(win, d.slug, d.draftPath)}: ${d.label} (${d.asks} asks, sha256 \`${d.sha256.slice(0, 12)}\`)`), ``,
    fileMd(win, "Report", `${win.outDir}report.md`),
  ].join("\n");
  const questions = [
    { id: "approve", type: "approval", label: "Install the ticked skill drafts for every agent?", required: true, description },
    {
      id: "drafts", type: "multi-select", label: "Drafts to install", required: false,
      description: "Approve with none ticked installs nothing and offers them again next week. Drafts left unticked on an approve with others ticked, a reject and a timeout are held back for 4 weeks.",
      options: drafts.map((d) => ({ value: d.slug, label: d.slug, description: `${d.label} (${d.asks} asks)` })),
    },
  ];
  const title = `Weekly dreaming ${win.runDate}: install ${drafts.length} skill draft${drafts.length === 1 ? "" : "s"} for every agent?`;
  await kvSet(ctx, `weekly/skills/${win.runDate}`, { status: "awaiting-approval", runDate: win.runDate, ...out });
  // postDm false opens the approval without a Slack card.
  return { runDate: win.runDate, count: drafts.length, ...out, title, questions, notified: isLive(a) };
}
