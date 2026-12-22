import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { allRows, countRows, degraded, fileUrl, ownWords, readJson, resolveWin, ROOT, rowsByIds, tailSql, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({ win: z.any().optional() });

const NOISE = /^(hi|hey|hello|status\??|how (are )?you( doing)?\??|\?+|ok|okay|y|yes|thanks?|ty|go|continue|check)$/i;
const STOP = new Set("please could would should there their about this that with from have what when which into your some just like make also need want lets let's does doing done can't cant dont don't them they will then than were been being here more most only over each other okay yeah thanks".split(" "));
function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/https?:\/\/\S+/g, " ").split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)));
}
function cleanAsk(raw: string, source: string): string {
  return ownWords(raw, source).replace(/<@[UW][A-Z0-9]+\|[^>]+>:\s*/g, "").replace(/<(https?:[^|>]+)\|[^>]*>/g, "$1").replace(/\s+/g, " ").trim();
}

/** Groups of asks that share words: single link, at least 2 shared words and a Jaccard of 0.25. A hint for the judge. */
function wordGroups(texts: string[]): Array<{ keywords: string[]; members: number[] }> {
  const T = texts.map(tokens);
  const parent = T.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r]!;
    return r;
  };
  T.forEach((x, i) => {
    for (let j = i + 1; j < T.length; j++) {
      const y = T[j]!;
      const shared = [...x].filter((w) => y.has(w)).length;
      if (shared >= 2 && shared / (x.size + y.size - shared) >= 0.25) parent[find(j)] = find(i);
    }
  });
  const groups = new Map<number, number[]>();
  T.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));
  return [...groups.values()].filter((g) => g.length >= 2).map((members) => {
    const freq = new Map<string, number>();
    for (const i of members) for (const w of T[i]!) freq.set(w, (freq.get(w) ?? 0) + 1);
    const keywords = [...freq].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 5).map(([w]) => w);
    return { keywords, members };
  });
}

// Root tasks a person started, from any user of the swarm.
const HUMAN_ASK = `"createdAt" >= $1 AND "createdAt" < $2 AND "parentTaskId" IS NULL AND "requestedByUserId" IS NOT NULL AND NOT coalesce("isHumanFree", false)
  AND (source IN ('slack', 'chat', 'comb') OR (source = 'ui' AND "taskType" IS NULL AND "creatorAgentId" IS NULL))`;

async function main(a: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const win = resolveWin(a);
  const params = [win.windowStart, win.windowEnd];
  const expected = await countRows(ctx, `agent_tasks WHERE ${HUMAN_ASK}`, params);
  const rows = await allRows(ctx, `SELECT id, source, "createdAt", "requestedByUserId" AS uid, ${tailSql("task", 2000)} AS t FROM agent_tasks WHERE ${HUMAN_ASK}`, params);
  const users = new Map((await rowsByIds(ctx, `SELECT id, name FROM users WHERE id`, [...new Set(rows.map((r) => String(r.uid)))])).map((u) => [String(u.id), String(u.name)]));
  const all = rows
    .map((r) => ({ id: String(r.id), source: r.source, at: new Date(r.createdAt).toISOString(), by: users.get(String(r.uid)) ?? r.uid, text: cleanAsk(String(r.t ?? ""), r.source).slice(0, 400) }))
    .sort((x, y) => (x.at < y.at ? -1 : 1));
  const asks = all.filter((x) => x.text && !NOISE.test(x.text));
  const groups = wordGroups(asks.map((x) => x.text)).map((g) => ({ keywords: g.keywords, askIds: g.members.map((i) => asks[i]!.id) }));

  // What already serves an ask. Agent-scoped and scratch scripts are throwaways, not automation.
  const liveAutomation: string[] = [];
  for (const [kind, sql] of [
    ["skill", `SELECT id, name FROM skills WHERE "isEnabled"`],
    ["workflow", `SELECT id, name FROM workflows WHERE enabled`],
    ["schedule", `SELECT id, name FROM scheduled_tasks WHERE enabled AND name IS NOT NULL AND coalesce("scheduleType", '') <> 'one_time'`],
    ["script", `SELECT id, name FROM scripts WHERE scope = 'global' AND name NOT LIKE 'scratch-%' AND NOT coalesce("isScratch", false)`],
  ] as const) {
    for (const r of await allRows(ctx, sql)) liveAutomation.push(`${kind}:${r.name}`);
  }
  liveAutomation.sort();
  const live = new Set(liveAutomation);

  // The running catalog the judge keeps: cluster id to label, asks and automation. Absent on the first run.
  const catalog = `${ROOT}/asks-catalog.json`;
  const known = Object.values(((await readJson(ctx, catalog))?.clusters ?? {}) as Record<string, any>).map((c) => ({
    id: c.id, label: c.label, asks: (c.asks ?? []).length, askIds: (c.asks ?? []).slice(-20).map((x: any) => x.id), firstSeen: c.firstSeen ?? null,
    automation: (c.automation ?? []).filter((n: string) => live.has(n)),
  }));

  const sample = wordGroups(["update the pricing page copy", "please update the copy on the pricing page", "zzqq nothing alike"]);
  const controls = {
    // An ask can arrive while this runs, so allow a small gap.
    evidence: { rowsRead: rows.length, countStar: expected, ok: Math.abs(rows.length - expected) <= 3 },
    groupingOk: sample.length === 1 && sample[0]!.members.join() === "0,1",
    automationOk: live.has("script:weekly-dreaming-asks-gather"),
    ok: false,
  };
  controls.ok = controls.evidence.ok && controls.groupingOk && controls.automationOk;
  if (!controls.ok) throw new Error(`ASKS_GATHER_CONTROLS_FAILED: ${JSON.stringify(controls)}`);

  const counts = { asks: all.length, noise: all.length - asks.length, toAssign: asks.length, knownClusters: known.length, wordGroups: groups.length };
  const file = `${win.outDir}asks-candidates.json`;
  await writeChecked(ctx, file, JSON.stringify({ runDate: win.runDate, window: { start: win.windowStart, end: win.windowEnd }, counts, catalog, knownClusters: known, asks, wordGroups: groups, liveAutomation }, null, 1));
  return { ok: true, runDate: win.runDate, file, link: fileUrl(win, file), catalog, counts, controls };
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  return await degraded("asks-gather", () => main(argsSchema.parse(rawArgs ?? {}), ctx));
}
