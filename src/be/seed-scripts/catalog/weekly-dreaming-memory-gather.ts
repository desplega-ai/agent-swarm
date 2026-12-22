import type { ScriptContext } from "swarm-sdk";
import * as z from "zod";
import { allRows, countRows, degraded, fileUrl, GATHER_TRUNC, NOT_EXTENSION, prevRun, readJson, resolveWin, rowsByIds, sha256, writeChecked } from "./weekly-dreaming-prelude";

export const argsSchema = z.object({
  win: z.any().optional(),
  sliceMod: z.number().int().positive().optional().describe("Re-judge 1/N of the older memories each week. Default 8, so the whole store about every 2 months"),
  maxWindow: z.number().int().positive().optional().describe("Most memories changed in the window to judge. Default 1500"),
  skipPrLookup: z.boolean().optional(),
});

const STOP = new Set("that this with from when have will them then they were what which into your their there about after before also only does dont never always should would could must more most some than just like each every over under same need uses used using memory memories agent agents swarm task tasks".split(" "));
function tokens(s: string): Set<string> {
  return new Set(s.toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)));
}
function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const LIVE = `scope = 'swarm' AND coalesce("chunkIndex", 0) = 0 AND ${NOT_EXTENSION} AND ("expiresAt" IS NULL OR "expiresAt" > $1)`;

async function main(a: z.infer<typeof argsSchema>, ctx: ScriptContext) {
  const win = resolveWin(a);
  const sliceMod = a.sliceMod ?? 8;
  const maxWindow = a.maxWindow ?? 1500;
  const slot = Math.floor(Date.parse(win.runDate) / (7 * 86400000)) % sliceMod;
  const now = new Date().toISOString();

  // The whole live swarm store: first chunk of each memory.
  const total = await countRows(ctx, `agent_memory WHERE ${LIVE}`, [now]);
  const all = await allRows(ctx, `SELECT id, "agentId", name, "createdAt", "updatedAt", coalesce("totalChunks", 1) AS chunks, substr(content, 1, 400) AS snip FROM agent_memory WHERE ${LIVE}`, [now]);
  const byId = new Map(all.map((m) => [String(m.id), m]));

  // Candidates: changed in the window, a rotating slice of the rest, and the previous run's findings that were not applied.
  const ws = Date.parse(win.windowStart);
  const we = Date.parse(win.windowEnd);
  const created = (m: any) => Date.parse(m.createdAt);
  const updated = (m: any) => Date.parse(m.updatedAt ?? m.createdAt);
  const inWin = (m: any) => [created(m), updated(m)].some((t) => t >= ws && t < we);
  // Newest first, so a maxWindow cut drops the oldest rows.
  const windowIds = all.filter(inWin).sort((x, y) => updated(y) - updated(x)).map((m) => String(m.id));
  const sliceIds = all.filter((m) => !inWin(m) && hash32(String(m.id)) % sliceMod === slot).map((m) => String(m.id));
  const prev = await prevRun(ctx, win, "memory-findings.json");
  const prevFindings = prev ? await readJson(ctx, `${prev.dir}memory-findings.json`) : undefined;
  const prevApply = prev ? await readJson(ctx, `${prev.dir}apply.json`) : undefined;
  const applied = new Set((prevApply?.writes ?? []).filter((w: any) => w.ok).map((w: any) => w.memoryId));
  const carried = ((Array.isArray(prevFindings) ? prevFindings : (prevFindings?.findings ?? [])) as any[])
    .filter((f) => ["high", "medium"].includes(f?.risk) && f?.memoryId && !applied.has(f.memoryId))
    .map((f) => ({ ...f, stillLive: byId.has(f.memoryId) }));
  const carriedIds = new Set<string>(carried.filter((f) => f.stillLive).map((f) => f.memoryId));
  const candIds = [...new Set([...windowIds.slice(0, maxWindow), ...sliceIds, ...carriedIds])];
  const full = new Map((await rowsByIds(ctx, `SELECT id, substr(content, 1, ${GATHER_TRUNC}) AS content, length(content) AS len, "contentHash", version FROM agent_memory WHERE id`, candIds)).map((r) => [String(r.id), r]));

  // Neighbors: the 3 most similar memories in the whole store, by shared words in name and opening.
  const words = new Map<string, Set<string>>();
  const postings = new Map<string, string[]>();
  for (const [id, m] of byId) {
    const t = tokens(`${m.name ?? ""} ${m.snip ?? ""}`);
    words.set(id, t);
    for (const w of t) {
      const p = postings.get(w);
      if (p) p.push(id);
      else postings.set(w, [id]);
    }
  }
  const neighbors = (id: string) => {
    const t = words.get(id) ?? new Set<string>();
    const overlap = new Map<string, number>();
    for (const w of t) {
      const p = postings.get(w) ?? [];
      if (p.length > 250) continue; // a word this common says nothing
      for (const o of p) if (o !== id) overlap.set(o, (overlap.get(o) ?? 0) + 1);
    }
    return [...overlap]
      .map(([o, n]) => ({ o, j: n / (t.size + (words.get(o)?.size ?? 0) - n) }))
      .filter((x) => x.j >= 0.2)
      .sort((x, y) => y.j - x.j || (x.o < y.o ? -1 : 1))
      .slice(0, 3)
      .map(({ o, j }) => {
        const m = byId.get(o);
        return { id: o, name: m?.name, agentId: m?.agentId, createdAt: m?.createdAt, jaccard: +j.toFixed(2), snippet: String(m?.snip ?? "").slice(0, 300) };
      });
  };

  // Live facts a memory can be checked against. Config keys: presence only, never a value.
  const on = (v: unknown) => v === true || Number(v) === 1;
  const names = new Map<string, any[]>();
  const add = (fact: any) => names.set(fact.name.toLowerCase(), [...(names.get(fact.name.toLowerCase()) ?? []), fact]);
  const scripts = await allRows(ctx, `SELECT id, name, scope, "updatedAt" FROM scripts WHERE name IS NOT NULL`);
  const schedules = await allRows(ctx, `SELECT id, name, enabled, "lastRunAt" FROM scheduled_tasks WHERE name IS NOT NULL`);
  const workflows = await allRows(ctx, `SELECT id, name, enabled FROM workflows WHERE name IS NOT NULL`);
  const skills = await allRows(ctx, `SELECT id, name, scope, "isEnabled", "lastInvokedAt" FROM skills WHERE name IS NOT NULL`);
  for (const s of scripts) add({ kind: "script", name: s.name, scope: s.scope, updatedAt: s.updatedAt });
  for (const s of schedules) add({ kind: "schedule", name: s.name, enabled: on(s.enabled), lastRunAt: s.lastRunAt });
  for (const w of workflows) add({ kind: "workflow", name: w.name, enabled: on(w.enabled) });
  for (const s of skills) add({ kind: "skill", name: s.name, scope: s.scope, enabled: on(s.isEnabled), lastInvokedAt: s.lastInvokedAt });
  const configKeys = new Map<string, string[]>();
  for (const c of await allRows(ctx, `SELECT id, key, scope FROM swarm_config WHERE key IS NOT NULL`)) configKeys.set(c.key, [...(configKeys.get(c.key) ?? []), c.scope]);

  const prs = new Map<string, Set<number>>();
  const factsFor = (text: string) => {
    const facts: any[] = [];
    for (const name of new Set(text.match(/\b[a-z0-9]+(?:-[a-z0-9]+){1,8}\b/g) ?? [])) {
      const hit = names.get(name);
      if (hit) facts.push(...hit);
      else if (/-(gate|check|sweep|audit|report|digest|sync|scan|gather|apply|verify|page|poll|daily|nightly|weekly)$/.test(name)) facts.push({ kind: "missing-name", name, note: "named like a script, schedule or workflow, and no live row has this exact name" });
    }
    for (const key of new Set(text.match(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+){1,6}\b/g) ?? [])) {
      if (configKeys.has(key) || /(KEY|TOKEN|SECRET|URL|ID|ENABLED|MODEL|PROVIDER|_MS|MODE)$/.test(key)) facts.push({ kind: "config", key, present: configKeys.has(key), scopes: configKeys.get(key) ?? [] });
    }
    const refs = [...text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g), ...text.matchAll(/\b([\w.-]+\/[\w.-]+)#(\d+)\b/g)];
    for (const ref of [...new Set(refs.map((m) => `${m[1]}#${m[2]}`))].slice(0, 8)) {
      const [repo, n] = ref.split("#") as [string, string];
      facts.push({ kind: "pr", repo, number: Number(n) });
    }
    return facts.slice(0, 25);
  };

  const inWindow = new Set(windowIds);
  const candidates = candIds.map((id) => {
    const m = byId.get(id);
    const f = full.get(id);
    const content = String(f?.content ?? m?.snip ?? "");
    const liveFacts = factsFor(`${m?.name ?? ""}\n${content}`);
    for (const p of liveFacts) if (p.kind === "pr") prs.set(p.repo, (prs.get(p.repo) ?? new Set()).add(p.number));
    return {
      id, name: m?.name, agentId: m?.agentId, createdAt: m?.createdAt, updatedAt: m?.updatedAt, version: f?.version, contentHash: f?.contentHash ?? null, chunks: Number(m?.chunks ?? 1),
      contentLen: Number(f?.len ?? content.length), truncated: Number(f?.len ?? 0) > GATHER_TRUNC,
      why: inWindow.has(id) ? "window" : carriedIds.has(id) ? "carried" : "rotating-slice",
      content, liveFacts, neighbors: neighbors(id),
    };
  });

  // Pull request states need GITHUB_TOKEN in the swarm config. Without it they stay "unknown" and the lane still runs.
  const states = new Map<string, any>();
  const prLookup = { attempted: 0, resolved: 0, error: null as string | null };
  if (!a.skipPrLookup) {
    for (const [repo, numbers] of prs) {
      const [owner, name] = repo.split("/");
      const list = [...numbers].slice(0, 400);
      for (let i = 0; i < list.length; i += 60) {
        const part = list.slice(i, i + 60);
        prLookup.attempted += part.length;
        try {
          const res: any = await ctx.stdlib.fetchJson("https://api.github.com/graphql", {
            method: "POST",
            headers: { Authorization: "Bearer [REDACTED:GITHUB_TOKEN]", "Content-Type": "application/json", "User-Agent": "agent-swarm" },
            body: JSON.stringify({
              query: `query($o:String!,$n:String!){ repository(owner:$o,name:$n){ ${part.map((n) => `p${n}: pullRequest(number:${n}){state mergedAt closedAt}`).join(" ")} } }`,
              variables: { o: owner, n: name },
            }),
          });
          const found = res?.data?.repository;
          if (!found) throw new Error(String(res?.errors?.[0]?.message ?? "no repository in the response"));
          for (const n of part) {
            if (!found[`p${n}`]) continue;
            states.set(`${repo}#${n}`, found[`p${n}`]);
            prLookup.resolved++;
          }
        } catch (e: any) {
          prLookup.error = String(e?.message ?? e).slice(0, 300);
        }
      }
    }
  }
  for (const c of candidates) for (const f of c.liveFacts) if (f.kind === "pr") Object.assign(f, states.get(`${f.repo}#${f.number}`) ?? { state: "unknown" });

  const isScript = (text: string) => factsFor(text).some((f) => f.kind === "script");
  const controls = {
    // Memories can be added while this runs, so allow a small gap.
    storeEvidence: { rowsRead: all.length, countStar: total, ok: Math.abs(all.length - total) <= 3 },
    positiveControlOk: isScript("run weekly-dreaming-memory-gather now"),
    negativeControlOk: !isScript("run zz-no-such-script-qq now"),
    contentOk: full.size === candIds.length,
    prLookup,
    ok: false,
  };
  controls.ok = controls.storeEvidence.ok && controls.positiveControlOk && controls.negativeControlOk && controls.contentOk;
  if (!controls.ok) throw new Error(`MEMORY_GATHER_CONTROLS_FAILED: ${JSON.stringify(controls)}`);

  const counts = {
    store: all.length, window: windowIds.length, windowKept: Math.min(windowIds.length, maxWindow), slice: sliceIds.length, sliceMod, slot,
    carried: carriedIds.size, carriedGone: carried.length - carriedIds.size, candidates: candidates.length, truncatedCandidates: candidates.filter((c) => c.truncated).length,
  };
  const file = `${win.outDir}memory-candidates.json`;
  const text = JSON.stringify({ runDate: win.runDate, window: { start: win.windowStart, end: win.windowEnd }, generatedAt: now, carriedFrom: prev?.dir ?? null, counts, carriedFindings: carried, candidates });
  await writeChecked(ctx, file, text);
  return { ok: true, runDate: win.runDate, file, sha256: await sha256(text), link: fileUrl(win, file), counts, liveFacts: { scripts: scripts.length, schedules: schedules.length, workflows: workflows.length, skills: skills.length, configKeys: configKeys.size, prsResolved: prLookup.resolved }, controls };
}

export default async function (rawArgs: z.infer<typeof argsSchema> | undefined, ctx: ScriptContext) {
  return await degraded("memory-gather", () => main(argsSchema.parse(rawArgs ?? {}), ctx));
}
