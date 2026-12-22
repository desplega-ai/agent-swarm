import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { fileUrl, isLive, laneValue, resolveWin, toolError, toolOk } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  report: z.any().optional().describe("Output of weekly-dreaming-report"),
  dryRun: z.any().optional(),
  postDm: z.any().optional(),
});

/** Sends the tl;dr and the decisions to win.dmTarget. */
export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  const a = argsSchema.parse(rawArgs ?? {});
  const win = resolveWin(a);
  const report = laneValue(a.report).value;
  if (!report?.tldr?.length) throw new Error("DM_NO_REPORT: the report step returned no tl;dr, so there is nothing to send");
  const path = `${win.outDir}report.md`;
  const url = fileUrl(win, path);
  // Slack writes links as <url|text>.
  const slack = (s: string) => s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "<$2|$1>");
  const decisions: string[] = report.decisions ?? [];
  const message = [
    `Weekly dreaming, ${win.runDate}: ${url ? `the <${url}|report>` : `report at \`${path}\` in agent-fs`}.`,
    ...report.tldr.map((l: string) => `• ${slack(l)}`),
    decisions.length ? "Decisions:" : "No decisions this week.",
    ...decisions.map((d, i) => `${i + 1}. ${slack(d)}`),
  ].join("\n\n");
  if (!isLive(a)) return { posted: false, reason: "muted: dryRun true or postDm false", preview: message.slice(0, 1500) };
  if (!win.dmTarget) throw new Error("DM_NO_TARGET: dmTarget is not set, so nothing was sent");
  const res: any = await ctx.swarm.slack_post({ channelId: win.dmTarget, message });
  if (!toolOk(res)) throw new Error(`DM_POST_FAILED: ${toolError(res)}`);
  return { posted: true, channelId: win.dmTarget, ts: res?.data?.messageTs ?? res?.messageTs ?? null };
}
